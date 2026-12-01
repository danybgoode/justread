import { formatOnboardingSummary, type FeedResult } from "@/lib/onboarding-summary";

// A new reader's first minutes: starter feeds, the signup notice, the welcome email.
//
// Shared by the two ways an account is born: the legacy email+password form (/api/register, which
// authenticates as the user with Basic auth) and the panfleto.com.mx sign-in (/api/accounts/session,
// which authenticates with the API key it just minted). Only the auth header differs.
//
// Signup provisioning is not allowed to hang. Node's fetch has no default timeout, so every outbound
// call carries a deadline and the feed loop a wall-clock budget on top of it. A dead feed costs the new
// reader that feed, not their signup. (Roadmap/02-onboarding-and-signup/onboarding-provisioning-reliability, D1.)

export const MINIFLUX_API_URL = process.env.MINIFLUX_API_URL || "http://localhost:8080/v1";

// The one list of starter feeds is panfleto-core's feeds.json (internal/ui/static/bin/feeds.json).
// The reader embeds it and serves it with its other static assets, so signup reads it from there
// rather than keeping a copy that drifts. The checksum path segment only drives caching.
const FEEDS_JSON_URL = new URL("/icon/feeds/feeds.json", MINIFLUX_API_URL).toString();

const FEED_TIMEOUT_MS = 15_000;
const NOTIFY_TIMEOUT_MS = 20_000;
const ONBOARDING_BUDGET_MS = 60_000;

const TELEGRAM_CHAT_ID = process.env.PANFLETO_TELEGRAM_CHAT_ID?.trim() || "1517743559";
const EMAIL_FROM = process.env.PANFLETO_EMAIL_FROM?.trim() || "Panflo <hello@panfleto.win>";

export type AuthHeaders = Record<string, string>;

export function describeError(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

type SuggestedFeed = { url: string; title: string; category: string; starter: boolean };

async function loadStarterFeeds(): Promise<SuggestedFeed[]> {
  try {
    const res = await fetch(FEEDS_JSON_URL, { cache: "no-store", signal: AbortSignal.timeout(FEED_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const feeds = (await res.json()) as SuggestedFeed[];
    const starters = feeds.filter((feed) => feed.starter);
    if (starters.length === 0) console.error(`No starter feeds in ${FEEDS_JSON_URL}`);
    return starters;
  } catch (e) {
    console.error(`Failed to load starter feeds from ${FEEDS_JSON_URL}:`, e);
    return [];
  }
}

// Subscribes the user (whoever `auth` authenticates as) to every starter feed, category by category.
// A partial provision is still a provision (D2): the user keeps what worked and every outcome is returned.
export type FeedChoice = { category: string; url: string };

export async function provisionStarterFeeds(auth: AuthHeaders): Promise<FeedResult[]> {
  return provisionFeeds(auth, await loadStarterFeeds());
}

// Subscribes the user to a given list (the sign-up picker's choice, or the starter list), category by category.
export async function provisionFeeds(auth: AuthHeaders, feeds: FeedChoice[]): Promise<FeedResult[]> {
  const categoryMap: Record<string, number> = {};
  const results: FeedResult[] = [];
  const deadline = Date.now() + ONBOARDING_BUDGET_MS;
  // A category that already failed fails the rest of its feeds immediately rather than re-attempting
  // a call we know is broken.
  const failedCategories = new Set<string>();

  for (const feed of feeds) {
    if (Date.now() > deadline) {
      results.push({ url: feed.url, reason: "onboarding deadline reached" });
      continue;
    }

    if (!categoryMap[feed.category] && !failedCategories.has(feed.category)) {
      try {
        const catRes = await fetch(`${MINIFLUX_API_URL}/categories`, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...auth },
          body: JSON.stringify({ title: feed.category }),
          signal: AbortSignal.timeout(FEED_TIMEOUT_MS),
        });

        if (catRes.ok) {
          const cat = await catRes.json();
          categoryMap[feed.category] = cat.id;
        } else {
          // The category may already exist: look it up instead.
          const catsRes = await fetch(`${MINIFLUX_API_URL}/categories`, {
            headers: auth,
            signal: AbortSignal.timeout(FEED_TIMEOUT_MS),
          });
          if (catsRes.ok) {
            const cats = (await catsRes.json()) as { id: number; title: string }[];
            const existingCat = cats.find((c) => c.title === feed.category);
            if (existingCat) categoryMap[feed.category] = existingCat.id;
          }
        }
      } catch (e) {
        console.error(`Failed to resolve category ${feed.category}:`, describeError(e));
      }
      if (!categoryMap[feed.category]) failedCategories.add(feed.category);
    }

    if (!categoryMap[feed.category]) {
      results.push({ url: feed.url, reason: `category ${feed.category} could not be created` });
      continue;
    }

    try {
      const feedRes = await fetch(`${MINIFLUX_API_URL}/feeds`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...auth },
        body: JSON.stringify({ feed_url: feed.url, category_id: categoryMap[feed.category] }),
        signal: AbortSignal.timeout(FEED_TIMEOUT_MS),
      });
      if (!feedRes.ok) {
        // Miniflux answers 500 for "this feed is unreachable", so a non-2xx is the normal way a dead
        // starter feed shows up; fetch only rejects on transport errors.
        const detail = await feedRes.text().catch(() => "");
        results.push({ url: feed.url, reason: `HTTP ${feedRes.status} ${detail.slice(0, 200)}`.trim() });
        console.error(`Failed to add feed ${feed.url}: HTTP ${feedRes.status}`);
        continue;
      }
      results.push({ url: feed.url });
    } catch (e) {
      results.push({ url: feed.url, reason: describeError(e) });
      console.error(`Failed to add feed ${feed.url}:`, describeError(e));
    }
  }

  return results;
}

export async function notifySignup(summary: string): Promise<void> {
  try {
    const telegramToken = process.env.TELEGRAM_BOT_TOKEN;
    if (!telegramToken) {
      console.warn("TELEGRAM_BOT_TOKEN is not set in environment variables");
      return;
    }
    const tgRes = await fetch(`https://api.telegram.org/bot${telegramToken}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: TELEGRAM_CHAT_ID, text: summary }),
      signal: AbortSignal.timeout(NOTIFY_TIMEOUT_MS),
    });
    // A wrong token or chat id answers 401/400 and fetch rejects on neither; silence in the channel
    // would read as "nobody signed up".
    if (!tgRes.ok) console.error(`Telegram rejected the signup notification: HTTP ${tgRes.status}`);
  } catch (tgError) {
    // The bot token is in the URL, so never log the error object itself (AGENTS.md rule 4).
    console.error(
      "Failed to send Telegram notification:",
      describeError(tgError).replaceAll(process.env.TELEGRAM_BOT_TOKEN ?? "\u0000", "<redacted>"),
    );
  }
}

export async function sendWelcomeEmail(email: string): Promise<void> {
  try {
    const resendApiKey = process.env.RESEND_API_KEY;
    if (!resendApiKey) {
      console.warn("RESEND_API_KEY is not set in environment variables");
      return;
    }
    const mailRes = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${resendApiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: EMAIL_FROM, to: [email], subject: "Welcome to Panfleto! 📰", html: WELCOME_HTML }),
      signal: AbortSignal.timeout(NOTIFY_TIMEOUT_MS),
    });
    // An unverified domain is a 403 and a bad payload a 422, neither of which rejects.
    if (!mailRes.ok) console.error(`Resend rejected the welcome email: HTTP ${mailRes.status}`);
  } catch (emailError) {
    console.error("Failed to send Welcome email:", describeError(emailError));
  }
}

// Everything a brand-new account gets, in order. Never throws: the account already exists by now.
// `starter: false` when the reader will pick their own sources next (panfleto.com.mx's sign-up picker).
export async function welcomeNewReader(
  email: string,
  auth: AuthHeaders,
  { starter = true }: { starter?: boolean } = {},
): Promise<void> {
  try {
    const results = starter ? await provisionStarterFeeds(auth) : [];
    console.log(
      `Onboarding finished: ${results.filter((r) => !r.reason).length}/${results.length} feeds added for ${email}`,
    );
    await notifySignup(formatOnboardingSummary(email, results));
    await sendWelcomeEmail(email);
  } catch (e) {
    console.error("Onboarding failed:", describeError(e));
  }
}

const WELCOME_HTML = `
                <div style="font-family: sans-serif; max-w-xl; margin: 0 auto; color: #333;">
                <img src="https://panfleto.win/panflo.png" alt="Panflo Mascot" style="width: 120px; height: auto; margin-bottom: 20px; display: block;" />
                <h1 style="color: #111;">Welcome to Panfleto! 🎉</h1>
                <p>Hello there,</p>
                <p>Thank you for signing up! Your account is ready, and we've pre-loaded some starter feeds to get you going.</p>
                <p>You can check out your new feeds right away at: <a href="https://app.panfleto.com.mx/feeds" style="color: #3b82f6; text-decoration: none; font-weight: bold;">app.panfleto.com.mx/feeds</a></p>
                <br/>
                <p>Panfleto is built differently. Here, you get to enjoy your reading <strong>100% free of ads, tracking, and manipulative algorithms</strong>. Just pure, chronological feeds.</p>
                
                <div style="background-color: #f9f9f9; padding: 15px; border-radius: 8px; margin: 20px 0; border: 1px solid #eaeaea;">
                  <h3 style="margin-top: 0;">⚡ Quick Cheat Sheet</h3>
                  <ul style="margin-bottom: 0; padding-left: 20px; line-height: 1.6;">
                    <li><strong>Spacebar:</strong> Scroll down (and to next article)</li>
                    <li><strong>Enter / o:</strong> Open focused article</li>
                    <li><strong>m:</strong> Toggle read/unread</li>
                    <li><strong>v:</strong> Open original site</li>
                    <li><strong>? :</strong> View all shortcuts!</li>
                  </ul>
                </div>
                
                <p><strong>A quick favor:</strong></p>
                <p>Panfleto is run entirely out of pocket by a single developer. If you enjoy the distraction-free experience, please consider chipping in to keep the servers running and the project ad-free.</p>
                <p>You can find the "Save Panflo" options at the bottom of any article or simply via our <a href="https://buymeacoffee.com/savepanflo" style="color: #BD5FFF; font-weight: bold; text-decoration: none;">Buy Me A Coffee</a>.</p>
                <br/>
                <p>Happy reading!</p>
                <p><em>— Panflo</em></p>
              </div>
            `;
