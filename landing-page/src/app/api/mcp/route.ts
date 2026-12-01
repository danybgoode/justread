import { NextRequest, NextResponse } from "next/server";
import {
  resolveToken,
  looksLikeToken,
  logSafe,
  legacyUseLogLine,
  bothFormsLogLine,
  AUTH_ERROR_MESSAGE,
  READER_UNAVAILABLE_MESSAGE,
  JSONRPC_AUTH_FAILED,
  JSONRPC_UPSTREAM_UNAVAILABLE,
} from "@/lib/mcp-auth";

const MINIFLUX_URL = "https://app.panfleto.com.mx/v1";

/**
 * Authenticate the credential before doing anything with it.
 *
 * Before this, only a tool call touched Miniflux, so `initialize` and `tools/list` answered happily to
 * any string at all - handing the full tool schema to an anonymous caller and making "is this token
 * still valid?" unanswerable, which matters the moment a token can be rotated.
 * (Roadmap/03-agent-surface/mcp-token-handling.)
 *
 * Three outcomes, not two. "The reader is down" must never be reported as "your token is wrong": a
 * user told their credential is unauthorized will rotate it, which breaks the connector they were
 * trying to fix and costs them a working setup during someone else's outage.
 */
type AuthOutcome = "ok" | "invalid" | "unavailable";

async function authenticate(token: string): Promise<AuthOutcome> {
  // Refuse a string that cannot be a credential BEFORE it reaches fetch. Two reasons, and the second
  // is the one that bites: Node rejects a header containing CRLF and quotes the offending value in
  // the exception, so an unsanitised catch would write a caller-controlled string - complete with a
  // forged second line matching the legacy-use marker - straight into the log D3's future decision
  // is counted from. It is also simply the right answer: a malformed token is invalid, not "the
  // reader is down".
  if (!looksLikeToken(token)) return "invalid";

  try {
    const res = await fetch(`${MINIFLUX_URL}/me`, {
      headers: { "X-Auth-Token": token },
      signal: AbortSignal.timeout(10_000),
    });
    if (res.ok) return "ok";
    // Only the reader's own "no" means the token is bad. A 5xx is the reader having a bad day.
    if (res.status === 401 || res.status === 403) return "invalid";
    console.error(`mcp-auth: Miniflux answered HTTP ${res.status} while validating a token`);
    return "unavailable";
  } catch (e) {
    // A timeout or a transport failure - never the token's fault.
    // logSafe even here: defence in depth, since this message is not ours.
    console.error(`mcp-auth: could not reach Miniflux to validate a token: ${logSafe(e instanceof Error ? e.message : String(e))}`);
    return "unavailable";
  }
}

// ─── Miniflux API helper ────────────────────────────────────────────────────

async function miniflux(token: string, path: string, options?: RequestInit) {
  const res = await fetch(`${MINIFLUX_URL}${path}`, {
    ...options,
    headers: {
      "X-Auth-Token": token,
      "Content-Type": "application/json",
      ...(options?.headers as Record<string, string> | undefined),
    },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Miniflux API error ${res.status}: ${body}`);
  }
  if (res.status === 204) return null;
  return res.json();
}

// ─── Tool definitions ────────────────────────────────────────────────────────

const TOOLS = [
  {
    name: "get_categories",
    description: "Lists all feed categories with their IDs and titles.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "manage_categories",
    description: "Create, update, or delete a feed category.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["create", "update", "delete"] },
        category_id: { type: "number", description: "Required for update and delete" },
        title: { type: "string", description: "Required for create and update" },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "add_feed",
    description: "Subscribes the user to a new RSS feed. Requires a feed_url and a category_id (use get_categories first).",
    inputSchema: {
      type: "object",
      properties: {
        feed_url: { type: "string" },
        category_id: { type: "number" },
      },
      required: ["feed_url", "category_id"],
      additionalProperties: false,
    },
  },
  {
    name: "get_unread_summary",
    description:
      "Returns the total number of unread entries and a breakdown by feed category. Use this first to understand what's waiting to be read.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "get_unread_entries",
    description:
      "Fetches the most recent unread articles across all subscribed feeds. Returns title, URL, feed name, category, and published date. Perfect for a quick news brief.",
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "number",
          description: "Maximum number of entries to return (1–50, default 20)",
        },
        category_id: {
          type: "number",
          description: "Optional: filter entries to a specific category ID",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_entry_content",
    description:
      "Fetches the full content of a specific article by its entry ID. Use this after get_unread_entries to read the body of an article.",
    inputSchema: {
      type: "object",
      properties: {
        entry_id: {
          type: "number",
          description: "The numeric ID of the entry to fetch",
        },
      },
      required: ["entry_id"],
      additionalProperties: false,
    },
  },
  {
    name: "search_entries",
    description:
      "Searches all feed entries (read and unread) by keyword. Returns matching articles with title, URL, feed, and a snippet.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Search query string",
        },
        limit: {
          type: "number",
          description: "Maximum results to return (1–50, default 15)",
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "get_feeds",
    description:
      "Lists all RSS feeds the user is subscribed to, grouped by category. Includes feed ID, title, URL, and unread count.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "get_daily_digest",
    description:
      "Generates a curated daily digest of today's articles across all feeds. Groups entries by category and returns a formatted summary with titles and links — ideal for a morning briefing.",
    inputSchema: {
      type: "object",
      properties: {
        limit_per_category: {
          type: "number",
          description: "Max articles per category (1–10, default 5)",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "mark_entries_read",
    description:
      "Marks one or more entries as read by their IDs. Use this after summarising articles for the user.",
    inputSchema: {
      type: "object",
      properties: {
        entry_ids: {
          type: "array",
          items: { type: "number" },
          description: "Array of entry IDs to mark as read",
        },
      },
      required: ["entry_ids"],
      additionalProperties: false,
    },
  },
  {
    name: "get_starred_entries",
    description:
      "Returns all bookmarked (starred) articles. These are articles the user explicitly saved for later reading.",
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "number",
          description: "Maximum entries to return (1–50, default 20)",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "update_feed",
    description: "Updates an existing feed's title or category.",
    inputSchema: {
      type: "object",
      properties: {
        feed_id: { type: "number" },
        title: { type: "string" },
        category_id: { type: "number" },
      },
      required: ["feed_id"],
      additionalProperties: false,
    },
  },
  {
    name: "remove_feed",
    description: "Unsubscribes from a feed and deletes it.",
    inputSchema: {
      type: "object",
      properties: {
        feed_id: { type: "number" },
      },
      required: ["feed_id"],
      additionalProperties: false,
    },
  },
  {
    name: "discover_feed",
    description: "Discovers an RSS feed from a website URL. Use this to automatically find the feed URL for a site before adding it.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string" },
      },
      required: ["url"],
      additionalProperties: false,
    },
  },
  {
    name: "toggle_bookmark",
    description: "Stars or unstars an article by its entry ID.",
    inputSchema: {
      type: "object",
      properties: {
        entry_id: { type: "number" },
      },
      required: ["entry_id"],
      additionalProperties: false,
    },
  },
  {
    name: "mark_feed_as_read",
    description: "Marks all entries in a specific feed as read.",
    inputSchema: {
      type: "object",
      properties: {
        feed_id: { type: "number" },
      },
      required: ["feed_id"],
      additionalProperties: false,
    },
  },
  {
    name: "mark_category_as_read",
    description: "Marks all entries in a specific category as read.",
    inputSchema: {
      type: "object",
      properties: {
        category_id: { type: "number" },
      },
      required: ["category_id"],
      additionalProperties: false,
    },
  },
  {
    name: "update_enclosure",
    description: "Updates media progression (playback tracking) for a podcast enclosure.",
    inputSchema: {
      type: "object",
      properties: {
        enclosure_id: { type: "number" },
        media_progression: { type: "number", description: "The playback position in seconds" },
      },
      required: ["enclosure_id", "media_progression"],
      additionalProperties: false,
    },
  },
  {
    name: "get_feed_entries",
    description: "Fetches entries scoped to a specific feed.",
    inputSchema: {
      type: "object",
      properties: {
        feed_id: { type: "number" },
        limit: { type: "number", description: "Default 20" },
        status: { type: "string", description: "unread, read, or all", enum: ["unread", "read", "all"] },
      },
      required: ["feed_id"],
      additionalProperties: false,
    },
  },
];

// ─── Tool implementations ────────────────────────────────────────────────────

async function callTool(
  token: string,
  toolName: string,
  args: Record<string, unknown>
): Promise<string> {
  switch (toolName) {
    case "get_categories": {
      const categories: any[] = await miniflux(token, "/categories");
      if (!categories || !categories.length) return "No categories found.";
      return categories.map((c: any) => `[ID: ${c.id}] ${c.title}`).join("\n");
    }

    case "manage_categories": {
      const { action, category_id, title } = args;
      if (action === "create") {
        if (!title) throw new Error("title is required for create");
        const res = await miniflux(token, "/categories", {
          method: "POST",
          body: JSON.stringify({ title }),
        });
        return `Category created with ID ${res.id}`;
      } else if (action === "update") {
        if (!category_id || !title) throw new Error("category_id and title required for update");
        await miniflux(token, `/categories/${category_id}`, {
          method: "PUT",
          body: JSON.stringify({ title }),
        });
        return `Category ${category_id} updated`;
      } else if (action === "delete") {
        if (!category_id) throw new Error("category_id required for delete");
        await miniflux(token, `/categories/${category_id}`, { method: "DELETE" });
        return `Category ${category_id} deleted`;
      }
      throw new Error(`Unknown action: ${action}`);
    }

    case "add_feed": {
      const { feed_url, category_id } = args;
      if (!feed_url || !category_id) throw new Error("feed_url and category_id are required");
      const res = await miniflux(token, "/feeds", {
        method: "POST",
        body: JSON.stringify({ feed_url, category_id }),
      });
      return `Feed added successfully! Feed ID: ${res.feed_id}`;
    }

    case "get_unread_summary": {
      const counters = await miniflux(token, "/feeds/counters");
      const feeds: any[] = await miniflux(token, "/feeds");
      const totalUnread = Object.values(counters?.unreads ?? {}).reduce(
        (s: number, v) => s + (v as number),
        0
      );
      // Group by category
      const byCategory: Record<string, number> = {};
      for (const feed of feeds) {
        const cat = feed.category?.title ?? "Uncategorized";
        const unread = counters?.unreads?.[feed.id] ?? 0;
        byCategory[cat] = (byCategory[cat] ?? 0) + unread;
      }
      const breakdown = Object.entries(byCategory)
        .filter(([, n]) => n > 0)
        .sort(([, a], [, b]) => b - a)
        .map(([cat, n]) => `  • ${cat}: ${n}`)
        .join("\n");
      return `Total unread: ${totalUnread}\n\nBy category:\n${breakdown || "  (none)"}`;
    }

    case "get_unread_entries": {
      const limit = Math.min(50, Math.max(1, Number(args.limit ?? 20)));
      const params = new URLSearchParams({
        status: "unread",
        limit: String(limit),
        order: "published_at",
        direction: "desc",
      });
      if (args.category_id) params.set("category_id", String(args.category_id));
      const data = await miniflux(token, `/entries?${params}`);
      const entries: any[] = data?.entries ?? [];
      if (!entries.length) return "No unread entries found.";
      return entries
        .map(
          (e: any) =>
            `[${e.id}] ${e.title}\n  Feed: ${e.feed?.title ?? "?"} (${e.feed?.category?.title ?? "?"})\n  Published: ${new Date(e.published_at).toLocaleDateString()}\n  URL: ${e.url}`
        )
        .join("\n\n");
    }

    case "get_entry_content": {
      const id = Number(args.entry_id);
      if (!id) return "Error: entry_id is required.";
      const entry: any = await miniflux(token, `/entries/${id}`);
      // Strip HTML tags for clean text
      const content = (entry.content ?? "")
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ")
        .trim();
      return `Title: ${entry.title}\nFeed: ${entry.feed?.title}\nURL: ${entry.url}\nPublished: ${new Date(entry.published_at).toLocaleDateString()}\n\n${content || "(No content available — open the URL to read)"}`;
    }

    case "search_entries": {
      const query = String(args.query ?? "").trim();
      if (!query) return "Error: query is required.";
      const limit = Math.min(50, Math.max(1, Number(args.limit ?? 15)));
      const params = new URLSearchParams({
        search: query,
        limit: String(limit),
      });
      const data = await miniflux(token, `/entries?${params}`);
      const entries: any[] = data?.entries ?? [];
      if (!entries.length) return `No entries found matching "${query}".`;
      return entries
        .map(
          (e: any) =>
            `[${e.id}] ${e.title}\n  Feed: ${e.feed?.title ?? "?"}\n  URL: ${e.url}`
        )
        .join("\n\n");
    }

    case "get_feeds": {
      const feeds: any[] = await miniflux(token, "/feeds");
      const counters = await miniflux(token, "/feeds/counters");
      // Group by category
      const grouped: Record<string, any[]> = {};
      for (const feed of feeds) {
        const cat = feed.category?.title ?? "Uncategorized";
        if (!grouped[cat]) grouped[cat] = [];
        grouped[cat].push({
          id: feed.id,
          title: feed.title,
          url: feed.feed_url,
          unread: counters?.unreads?.[feed.id] ?? 0,
        });
      }
      return Object.entries(grouped)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([cat, items]) => {
          const lines = items.map(
            (f) => `  [${f.id}] ${f.title} — ${f.unread} unread`
          );
          return `${cat}:\n${lines.join("\n")}`;
        })
        .join("\n\n");
    }

    case "get_daily_digest": {
      const limitPerCat = Math.min(10, Math.max(1, Number(args.limit_per_category ?? 5)));
      const today = new Date();
      today.setHours(0, 0, 0, 0);
      // Fetch recent unread entries (more than we need, then filter by today)
      const params = new URLSearchParams({
        status: "unread",
        limit: "200",
        order: "published_at",
        direction: "desc",
      });
      const data = await miniflux(token, `/entries?${params}`);
      const entries: any[] = data?.entries ?? [];
      // Group by category, keep only today's articles
      const grouped: Record<string, any[]> = {};
      for (const e of entries) {
        const pub = new Date(e.published_at);
        const cat = e.feed?.category?.title ?? "Uncategorized";
        if (!grouped[cat]) grouped[cat] = [];
        if (grouped[cat].length < limitPerCat) {
          grouped[cat].push(e);
        }
      }
      if (!Object.keys(grouped).length) {
        return "No unread entries available for today's digest.";
      }
      const dateStr = new Date().toLocaleDateString("en-US", {
        weekday: "long",
        year: "numeric",
        month: "long",
        day: "numeric",
      });
      const sections = Object.entries(grouped)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([cat, items]) => {
          const lines = items.map((e: any) => `  • ${e.title}\n    ${e.url}`);
          return `## ${cat}\n${lines.join("\n")}`;
        });
      return `# Panfleto Daily Digest — ${dateStr}\n\n${sections.join("\n\n")}`;
    }

    case "mark_entries_read": {
      const ids = (args.entry_ids as number[]) ?? [];
      if (!ids.length) return "Error: entry_ids array is required.";
      await miniflux(token, "/entries", {
        method: "PUT",
        body: JSON.stringify({ entry_ids: ids, status: "read" }),
      });
      return `Marked ${ids.length} entr${ids.length === 1 ? "y" : "ies"} as read.`;
    }

    case "get_starred_entries": {
      const limit = Math.min(50, Math.max(1, Number(args.limit ?? 20)));
      const params = new URLSearchParams({
        starred: "true",
        limit: String(limit),
        order: "published_at",
        direction: "desc",
      });
      const data = await miniflux(token, `/entries?${params}`);
      const entries: any[] = data?.entries ?? [];
      if (!entries.length) return "No starred entries found.";
      return entries
        .map(
          (e: any) =>
            `[${e.id}] ${e.title}\n  Feed: ${e.feed?.title ?? "?"}\n  URL: ${e.url}`
        )
        .join("\n\n");
    }

    case "update_feed": {
      const { feed_id, title, category_id } = args;
      if (!feed_id) throw new Error("feed_id is required");
      const payload: any = {};
      if (title !== undefined) payload.title = title;
      if (category_id !== undefined) payload.category_id = category_id;
      await miniflux(token, `/feeds/${feed_id}`, {
        method: "PUT",
        body: JSON.stringify(payload),
      });
      return `Feed ${feed_id} updated successfully.`;
    }

    case "remove_feed": {
      const { feed_id } = args;
      if (!feed_id) throw new Error("feed_id is required");
      await miniflux(token, `/feeds/${feed_id}`, { method: "DELETE" });
      return `Feed ${feed_id} deleted successfully.`;
    }

    case "discover_feed": {
      const { url } = args;
      if (!url) throw new Error("url is required");
      const res: any[] = await miniflux(token, "/discover", {
        method: "POST",
        body: JSON.stringify({ url: String(url) }),
      });
      if (!res || !res.length) return `No feeds discovered for ${url}.`;
      return res.map((f: any) => `Title: ${f.title}\nURL: ${f.url}\nType: ${f.type}`).join("\n\n");
    }

    case "toggle_bookmark": {
      const { entry_id } = args;
      if (!entry_id) throw new Error("entry_id is required");
      await miniflux(token, `/entries/${entry_id}/star`, { method: "PUT" });
      return `Entry ${entry_id} bookmark toggled.`;
    }

    case "mark_feed_as_read": {
      const { feed_id } = args;
      if (!feed_id) throw new Error("feed_id is required");
      await miniflux(token, `/feeds/${feed_id}/mark-all-as-read`, { method: "PUT" });
      return `All entries in feed ${feed_id} marked as read.`;
    }

    case "mark_category_as_read": {
      const { category_id } = args;
      if (!category_id) throw new Error("category_id is required");
      await miniflux(token, `/categories/${category_id}/mark-all-as-read`, { method: "PUT" });
      return `All entries in category ${category_id} marked as read.`;
    }

    case "update_enclosure": {
      const { enclosure_id, media_progression } = args;
      if (!enclosure_id || media_progression === undefined) throw new Error("enclosure_id and media_progression required");
      await miniflux(token, `/enclosures/${enclosure_id}`, {
        method: "PUT",
        body: JSON.stringify({ media_progression: Number(media_progression) }),
      });
      return `Enclosure ${enclosure_id} progression updated to ${media_progression}s.`;
    }

    case "get_feed_entries": {
      const { feed_id, limit, status } = args;
      if (!feed_id) throw new Error("feed_id is required");
      const numLimit = Math.min(50, Math.max(1, Number(limit ?? 20)));
      const params = new URLSearchParams({
        limit: String(numLimit),
        order: "published_at",
        direction: "desc",
      });
      if (status && status !== "all") {
        params.set("status", String(status));
      }
      const data = await miniflux(token, `/feeds/${feed_id}/entries?${params}`);
      const entries: any[] = data?.entries ?? [];
      if (!entries.length) return "No entries found for this feed.";
      return entries
        .map(
          (e: any) =>
            `[${e.id}] ${e.title}\n  Published: ${new Date(e.published_at).toLocaleDateString()}\n  URL: ${e.url}`
        )
        .join("\n\n");
    }

    default:
      throw new Error(`Unknown tool: ${toolName}`);
  }
}

// ─── MCP JSON-RPC handler ────────────────────────────────────────────────────

function jsonRpcError(id: unknown, code: number, message: string) {
  return NextResponse.json(
    { jsonrpc: "2.0", id, error: { code, message } },
    { status: 200 } // MCP spec: always 200, error in body
  );
}

function jsonRpcResult(id: unknown, result: unknown) {
  return NextResponse.json({ jsonrpc: "2.0", id, result });
}

export async function POST(req: NextRequest) {
  // 1. Parse the body FIRST, so every reply - including a rejection - can echo the request's `id`.
  //    MCP clients correlate responses by id; an error with `id: null` is a response the client drops
  //    on the floor, and the user sees a hang instead of the reason.
  let body: any;
  try {
    body = await req.json();
  } catch {
    // A body we could not parse genuinely has no id. This is the one case where null is correct.
    return jsonRpcError(null, -32700, "Parse error: invalid JSON");
  }

  const { jsonrpc, method, params, id } = body ?? {};
  if (jsonrpc !== "2.0") {
    return jsonRpcError(id ?? null, -32600, "Invalid Request: jsonrpc must be '2.0'");
  }

  // 2. Find the credential. Header first (D2/story 2.1); the query form still works because it is the
  //    only one claude.ai can use today, and it is deliberately given no removal date.
  const auth = resolveToken(req.headers.get("authorization"), req.nextUrl.searchParams.get("token"));

  // One reply for every authentication failure - no credential, wrong credential, wrong form - so
  // nothing here can be used to probe which part was wrong. "Reader unavailable" is a DIFFERENT
  // answer on purpose: telling someone their token is bad when it isn't makes them rotate a working
  // credential.
  const outcome = auth.token ? await authenticate(auth.token) : "invalid";
  if (outcome === "unavailable") {
    return jsonRpcError(id ?? null, JSONRPC_UPSTREAM_UNAVAILABLE, READER_UNAVAILABLE_MESSAGE);
  }
  if (outcome !== "ok") {
    return jsonRpcError(id ?? null, JSONRPC_AUTH_FAILED, AUTH_ERROR_MESSAGE);
  }

  if (auth.source === "query") {
    // The fact, never the token. This count is what makes "can the query form go away yet?" a
    // question with an answer instead of a guess.
    console.log(legacyUseLogLine(req.headers.get("user-agent")));
  }
  if (auth.bothPresent) {
    // A client configured with both forms is mid-migration; worth seeing separately from a pure
    // legacy client, because it will keep working when the query form eventually goes.
    console.log(bothFormsLogLine(req.headers.get("user-agent")));
  }
  const token = auth.token as string;

  // 3. Handle MCP methods
  try {
    switch (method) {
      // ── initialize ──────────────────────────────────────────────────────────
      case "initialize":
        return jsonRpcResult(id, {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: {
            name: "panfleto-mcp",
            version: "1.0.0",
            description: "AI assistant integration for Panfleto RSS reader",
          },
        });

      // ── notifications/initialized (no response needed) ───────────────────
      case "notifications/initialized":
        return new NextResponse(null, { status: 204 });

      // ── tools/list ──────────────────────────────────────────────────────────
      case "tools/list":
        return jsonRpcResult(id, { tools: TOOLS });

      // ── tools/call ──────────────────────────────────────────────────────────
      case "tools/call": {
        const toolName = params?.name;
        const toolArgs = params?.arguments ?? {};
        if (!toolName) return jsonRpcError(id, -32602, "Missing params.name");

        const tool = TOOLS.find((t) => t.name === toolName);
        if (!tool) return jsonRpcError(id, -32602, `Unknown tool: ${toolName}`);

        try {
          const text = await callTool(token, toolName, toolArgs);
          return jsonRpcResult(id, {
            content: [{ type: "text", text }],
          });
        } catch (err: any) {
          // Tool execution errors go in content with isError flag
          return jsonRpcResult(id, {
            content: [{ type: "text", text: err.message }],
            isError: true,
          });
        }
      }

      // ── ping ────────────────────────────────────────────────────────────────
      case "ping":
        return jsonRpcResult(id, {});

      default:
        return jsonRpcError(id, -32601, `Method not found: ${method}`);
    }
  } catch (err: any) {
    return jsonRpcError(id, -32603, `Internal error: ${err.message}`);
  }
}

// GET: basic info for browsers visiting the URL directly
export async function GET(req: NextRequest) {
  // A browser visiting the URL. Deliberately says nothing about whether the credential it was given is
  // valid - that is what POST is for, and answering here would make this a token oracle.
  const auth = resolveToken(req.headers.get("authorization"), req.nextUrl.searchParams.get("token"));
  return NextResponse.json({
    name: "Panfleto MCP Server",
    version: "1.0.0",
    protocol: "MCP Streamable HTTP (2024-11-05)",
    description: "Connect your AI assistant to your Panfleto RSS reader",
    status: auth.token ? "token_provided" : "no_token",
    usage: {
      recommended: {
        url: "https://panfleto.win/api/mcp",
        header: "Authorization: Bearer YOUR_PANFLETO_MCP_TOKEN",
        note: "Supported by Cursor and Continue. Keeps the credential out of proxy logs, browser history and referrer headers.",
      },
      also_supported: {
        url: "https://panfleto.win/api/mcp?token=YOUR_PANFLETO_MCP_TOKEN",
        note: "Still fully supported, with no removal date - it is the form claude.ai custom connectors can use today. If both are sent, the header wins.",
      },
      how_to_get_token: "Visit https://app.panfleto.com.mx/integrations",
      compatible_clients: ["Claude.ai", "Claude Code", "Cursor", "Continue", "any MCP-compatible client"],
    },
    tools: TOOLS.map((t) => ({ name: t.name, description: t.description })),
  });
}
