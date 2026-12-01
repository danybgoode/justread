import { NextResponse } from "next/server";

import { bearerMatches, parseSubscribeRequest } from "@/lib/accounts";
import { describeError, MINIFLUX_API_URL, provisionFeeds } from "@/lib/provision";

// POST /api/accounts/subscribe — panfleto.com.mx's sign-up picker hands over what a new reader chose. Server
// to server (bearer ACCOUNTS_CONNECTOR_KEY). The reader's own key authenticates the subscriptions, so they
// can only land in that reader's account. Answers 202 at once: Miniflux fetches every feed as it subscribes,
// which takes longer than a redirect should wait.

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  if (!bearerMatches(req.headers.get("authorization"), process.env.ACCOUNTS_CONNECTOR_KEY)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const request = parseSubscribeRequest(await req.json().catch(() => null));
  if (!request) return NextResponse.json({ error: "bad_request" }, { status: 400 });

  // Check the key before accepting the job, so a revoked key is a 401 the caller can act on, not a silent no-op.
  const me = await fetch(`${MINIFLUX_API_URL}/me`, {
    headers: { "X-Auth-Token": request.token },
    signal: AbortSignal.timeout(10_000),
  }).catch(() => null);
  if (!me) return NextResponse.json({ error: "unavailable" }, { status: 503 });
  if (me.status === 401) return NextResponse.json({ error: "token" }, { status: 401 });
  if (!me.ok) return NextResponse.json({ error: "unavailable" }, { status: 503 });
  const { id } = (await me.json()) as { id: number };

  void provisionFeeds({ "X-Auth-Token": request.token }, request.feeds)
    .then((results) =>
      console.log(`[accounts] picker: ${results.filter((r) => !r.reason).length}/${results.length} feeds for user ${id}`),
    )
    .catch((e) => console.error("[accounts] picker provisioning failed:", describeError(e)));

  return NextResponse.json({ accepted: request.feeds.length }, { status: 202 });
}
