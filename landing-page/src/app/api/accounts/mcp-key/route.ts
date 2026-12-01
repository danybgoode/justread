import { randomBytes } from "node:crypto";
import { NextResponse } from "next/server";
import { Pool } from "pg";

import { bearerMatches } from "@/lib/accounts";
import { MINIFLUX_API_URL } from "@/lib/provision";

// POST /api/accounts/mcp-key — panfleto.com.mx/conectar asks for the reader's MCP credential, so it can show
// ready-to-paste configs. Server to server (bearer ACCOUNTS_CONNECTOR_KEY); the reader is whoever their own
// key ({ token }) authenticates as. The credential is the same one the reader's Settings → Integraciones
// panel creates: an API key labelled "Panfleto MCP", reused if it exists. Separate from the key the site
// signs in with, so revoking one never breaks the other.

export const dynamic = "force-dynamic";

const MCP_DESCRIPTION = "Panfleto MCP";

let pool: Pool | null = null;
const db = () => {
  pool ??= new Pool({ connectionString: process.env.ACCOUNTS_DATABASE_URL, max: 2, connectionTimeoutMillis: 5_000 });
  return pool;
};

export async function POST(req: Request) {
  if (!bearerMatches(req.headers.get("authorization"), process.env.ACCOUNTS_CONNECTOR_KEY)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const { token } = ((await req.json().catch(() => ({}))) ?? {}) as { token?: unknown };
  if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token)) {
    return NextResponse.json({ error: "bad_request" }, { status: 400 });
  }

  const me = await fetch(`${MINIFLUX_API_URL}/me`, {
    headers: { "X-Auth-Token": token },
    signal: AbortSignal.timeout(10_000),
  }).catch(() => null);
  if (!me) return NextResponse.json({ error: "unavailable" }, { status: 503 });
  if (me.status === 401) return NextResponse.json({ error: "token" }, { status: 401 });
  if (!me.ok) return NextResponse.json({ error: "unavailable" }, { status: 503 });
  const { id } = (await me.json()) as { id: number };

  try {
    const existing = await db().query(
      "SELECT token FROM api_keys WHERE user_id = $1 AND description = $2 ORDER BY id LIMIT 1",
      [id, MCP_DESCRIPTION],
    );
    const mcpToken =
      existing.rows[0]?.token ??
      (
        await db().query("INSERT INTO api_keys (user_id, token, description) VALUES ($1, $2, $3) RETURNING token", [
          id,
          randomBytes(32).toString("hex"),
          MCP_DESCRIPTION,
        ])
      ).rows[0].token;
    return NextResponse.json({ token: mcpToken }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    console.error("[accounts] mcp-key failed:", e instanceof Error ? e.message : String(e));
    return NextResponse.json({ error: "unavailable" }, { status: 503 });
  }
}
