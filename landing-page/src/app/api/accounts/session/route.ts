import { randomBytes } from "node:crypto";
import { NextResponse } from "next/server";
import { Pool } from "pg";

import { type AccountDeps, bearerMatches, parseIdentity, resolveAccount, type ReaderUser } from "@/lib/accounts";
import { describeError, MINIFLUX_API_URL, welcomeNewReader } from "@/lib/provision";

// POST /api/accounts/session — panfleto.com.mx's server asks for the reader account behind an Auth0 identity
// it has just verified, and a key to read that account with. Server to server only: the bearer is
// ACCOUNTS_CONNECTOR_KEY, shared with the editorial app on Vercel and never sent to a browser.
//
// Users are created through Miniflux's admin API (so Miniflux's own validation and defaults apply). Two
// things that API cannot do are done in Miniflux's own tables: linking an existing user to an OIDC identity
// (UserModificationRequest has no openid_connect_id) and minting a key for a user without their password
// (POST /v1/api-keys only acts as the caller). Both are single-row writes to columns Miniflux owns the
// meaning of, written exactly as Miniflux writes them (storage.CreateAPIKey: 32 random bytes, hex).

export const dynamic = "force-dynamic";

const ADMIN_USERNAME = process.env.MINIFLUX_ADMIN_USERNAME || "admin";
const ADMIN_PASSWORD = process.env.MINIFLUX_ADMIN_PASSWORD || "admin_password";
const CALL_TIMEOUT_MS = 15_000;

let pool: Pool | null = null;
function db(): Pool {
  pool ??= new Pool({ connectionString: process.env.ACCOUNTS_DATABASE_URL, max: 3, connectionTimeoutMillis: 5_000 });
  return pool;
}

const toUser = (row: { id: string | number; username: string; openid_connect_id: string | null }): ReaderUser => ({
  id: Number(row.id),
  username: row.username,
  openidConnectId: row.openid_connect_id ?? "",
});

const deps: AccountDeps = {
  async findBySub(sub) {
    const { rows } = await db().query("SELECT id, username, openid_connect_id FROM users WHERE openid_connect_id = $1", [sub]);
    return rows[0] ? toUser(rows[0]) : null;
  },
  async findByUsername(username) {
    const { rows } = await db().query(
      "SELECT id, username, openid_connect_id FROM users WHERE lower(username) = lower($1) ORDER BY id LIMIT 1",
      [username],
    );
    return rows[0] ? toUser(rows[0]) : null;
  },
  async linkSub(userId, sub) {
    // The guard repeats the decision in SQL so a concurrent link can't be overwritten.
    const { rowCount } = await db().query(
      "UPDATE users SET openid_connect_id = $2 WHERE id = $1 AND coalesce(openid_connect_id, '') IN ('', $2)",
      [userId, sub],
    );
    if (rowCount !== 1) throw new Error("link lost a race");
  },
  async createUser(username, sub) {
    const res = await fetch(`${MINIFLUX_API_URL}/users`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Basic " + Buffer.from(`${ADMIN_USERNAME}:${ADMIN_PASSWORD}`).toString("base64"),
      },
      // The password is never used (the reader signs in through Auth0); Miniflux requires one.
      body: JSON.stringify({ username, password: randomBytes(24).toString("hex"), is_admin: false, openid_connect_id: sub }),
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`create user: HTTP ${res.status} ${(await res.text().catch(() => "")).slice(0, 200)}`);
    const user = (await res.json()) as { id: number; username: string };
    return { id: user.id, username: user.username, openidConnectId: sub };
  },
  async findKey(userId, description) {
    const { rows } = await db().query(
      "SELECT token FROM api_keys WHERE user_id = $1 AND description = $2 ORDER BY id LIMIT 1",
      [userId, description],
    );
    return rows[0]?.token ?? null;
  },
  async createKey(userId, description) {
    const { rows } = await db().query(
      "INSERT INTO api_keys (user_id, token, description) VALUES ($1, $2, $3) RETURNING token",
      [userId, randomBytes(32).toString("hex"), description],
    );
    return rows[0].token as string;
  },
};

export async function POST(req: Request) {
  if (!bearerMatches(req.headers.get("authorization"), process.env.ACCOUNTS_CONNECTOR_KEY)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  if (!process.env.ACCOUNTS_DATABASE_URL) {
    console.error("[accounts] ACCOUNTS_DATABASE_URL is not set");
    return NextResponse.json({ error: "unavailable" }, { status: 503 });
  }

  const body = await req.json().catch(() => null);
  const identity = parseIdentity(body);
  // false when panfleto.com.mx will show the new reader its source picker instead of the fixed starter list.
  const starter = (body as { starter?: unknown } | null)?.starter !== false;
  if (!identity) return NextResponse.json({ error: "bad_identity" }, { status: 400 });

  try {
    const result = await resolveAccount(identity, deps);
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });

    if (result.created) {
      // The reader is waiting on a sign-in redirect, not on their starter feeds: provision in the
      // background (this is a long-lived Node server, so the promise outlives the response).
      void welcomeNewReader(identity.email, { "X-Auth-Token": result.token }, { starter });
    }
    console.log(`[accounts] ${result.created ? "created" : result.linked ? "linked" : "signed in"} user ${result.userId}`);

    return NextResponse.json(
      { userId: result.userId, username: result.username, token: result.token, created: result.created },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (e) {
    console.error("[accounts] session failed:", describeError(e));
    return NextResponse.json({ error: "unavailable" }, { status: 503 });
  }
}
