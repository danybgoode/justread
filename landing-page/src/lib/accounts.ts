import { createHash, timingSafeEqual } from "node:crypto";

// One account across panfleto.com.mx and the reader (Panfleto consolidation, P2).
//
// panfleto.com.mx signs a reader in with Auth0, then asks this service, server to server, for "the reader
// account behind this Auth0 identity, and a key to read it with". The reader (Miniflux) keys its OIDC users
// on `openid_connect_id` = the Auth0 `sub`, which is what Miniflux's own "Sign in with Auth0" does on
// app.panfleto.com.mx, so both doors open the same account.
//
// This file is the decisions only; the route supplies the database and Miniflux calls (deps).

export const ACCOUNT_KEY_DESCRIPTION = "panfleto.com.mx";

// A shared secret shorter than this is a misconfiguration, not a key.
const MIN_KEY_LENGTH = 32;

export function bearerMatches(header: string | null, expected: string | undefined): boolean {
  if (!expected || expected.length < MIN_KEY_LENGTH || !header?.startsWith("Bearer ")) return false;
  // Hash both sides so the comparison is constant-time whatever the presented length.
  const a = createHash("sha256").update(header.slice("Bearer ".length)).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

export type Identity = { sub: string; email: string; emailVerified: boolean };

export function parseIdentity(body: unknown): Identity | null {
  if (!body || typeof body !== "object") return null;
  const { sub, email: rawEmail, email_verified } = body as Record<string, unknown>;
  if (typeof sub !== "string" || sub.length < 3 || sub.length > 255 || /[\s]/.test(sub)) return null;
  if (typeof rawEmail !== "string") return null;
  const email = rawEmail.trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
  return { sub, email, emailVerified: email_verified === true };
}

export type ReaderUser = { id: number; username: string; openidConnectId: string };

export type AccountDeps = {
  findBySub(sub: string): Promise<ReaderUser | null>;
  findByUsername(username: string): Promise<ReaderUser | null>;
  linkSub(userId: number, sub: string): Promise<void>;
  createUser(username: string, sub: string): Promise<ReaderUser>;
  findKey(userId: number, description: string): Promise<string | null>;
  createKey(userId: number, description: string): Promise<string>;
};

export type AccountResult =
  | { ok: true; userId: number; username: string; token: string; created: boolean; linked: boolean }
  | { ok: false; status: 409; error: "email_unverified" | "linked_elsewhere" };

export async function resolveAccount(identity: Identity, deps: AccountDeps): Promise<AccountResult> {
  let user = await deps.findBySub(identity.sub);
  let created = false;
  let linked = false;

  if (!user) {
    const existing = await deps.findByUsername(identity.email);
    if (existing) {
      // An account with this email already exists (the legacy email+password signup, or Miniflux's own
      // OIDC flow under another identity). Joining them hands that account to whoever controls this Auth0
      // identity, so only a verified email may do it, and never over another identity's link.
      if (existing.openidConnectId && existing.openidConnectId !== identity.sub) {
        return { ok: false, status: 409, error: "linked_elsewhere" };
      }
      if (!identity.emailVerified) return { ok: false, status: 409, error: "email_unverified" };
      await deps.linkSub(existing.id, identity.sub);
      user = { ...existing, openidConnectId: identity.sub };
      linked = true;
    } else {
      user = await deps.createUser(identity.email, identity.sub);
      created = true;
    }
  }

  // One key per account for panfleto.com.mx, reused across sign-ins so the reader's key list doesn't grow
  // with every visit. It is visible (and revocable) in the reader under Settings → API Keys.
  const token =
    (await deps.findKey(user.id, ACCOUNT_KEY_DESCRIPTION)) ?? (await deps.createKey(user.id, ACCOUNT_KEY_DESCRIPTION));

  return { ok: true, userId: user.id, username: user.username, token, created, linked };
}

// ── The sign-up picker's choice (/api/accounts/subscribe) ──────────────────────────────────────────────
// What a new reader confirmed: feed URLs with the category to file them under. Bounded and validated here
// so the background job only ever sees http(s) URLs and short titles.

export const MAX_CHOSEN_FEEDS = 200;
const TOKEN_PATTERN = /^[a-f0-9]{64}$/;

export type Choice = { category: string; url: string };

export function parseSubscribeRequest(body: unknown): { feeds: Choice[]; token: string } | null {
  if (!body || typeof body !== "object") return null;
  const { token, feeds } = body as Record<string, unknown>;
  if (typeof token !== "string" || !TOKEN_PATTERN.test(token)) return null;
  if (!Array.isArray(feeds) || feeds.length === 0 || feeds.length > MAX_CHOSEN_FEEDS) return null;
  const seen = new Set<string>();
  const out: Choice[] = [];
  for (const item of feeds) {
    if (!item || typeof item !== "object") return null;
    const { url, category } = item as Record<string, unknown>;
    if (typeof url !== "string" || url.length > 2048 || !/^https?:\/\/[^\s]+$/i.test(url)) return null;
    const title = typeof category === "string" && category.trim() ? category.trim().slice(0, 80) : "Otros";
    if (seen.has(url)) continue;
    seen.add(url);
    out.push({ category: title, url });
  }
  return { feeds: out, token };
}
