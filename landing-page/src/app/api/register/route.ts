import { NextResponse } from "next/server";
import { MINIFLUX_API_URL, welcomeNewReader } from "@/lib/provision";

// The legacy email+password signup on panfleto.win. panfleto.com.mx signs readers in with Auth0 through
// /api/accounts/session instead; this route stays until the panfleto.win landing is retired.
const ADMIN_USERNAME = process.env.MINIFLUX_ADMIN_USERNAME || "admin";
const ADMIN_PASSWORD = process.env.MINIFLUX_ADMIN_PASSWORD || "admin_password";
const CREATE_TIMEOUT_MS = 15_000;

export async function POST(req: Request) {
  try {
    const { email, password } = await req.json();

    if (!email || !password) {
      return NextResponse.json({ message: "Email and password are required" }, { status: 400 });
    }

    const authHeader = "Basic " + Buffer.from(`${ADMIN_USERNAME}:${ADMIN_PASSWORD}`).toString("base64");

    const userRes = await fetch(`${MINIFLUX_API_URL}/users`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: authHeader },
      body: JSON.stringify({ username: email, password, is_admin: false }),
      signal: AbortSignal.timeout(CREATE_TIMEOUT_MS),
    });

    if (!userRes.ok) {
      const errorData = await userRes.json().catch(() => ({}));
      return NextResponse.json(
        { message: errorData.error_message || "Failed to create account. User may already exist." },
        { status: userRes.status },
      );
    }

    const user = await userRes.json();

    // Runs inside the request the new reader is waiting on, as before: the form shows "ready" only once
    // the starter feeds are in.
    await welcomeNewReader(email, {
      Authorization: "Basic " + Buffer.from(`${email}:${password}`).toString("base64"),
    });

    return NextResponse.json({ success: true, userId: user.id }, { status: 200 });
  } catch (error: unknown) {
    console.error("Registration error:", error);
    return NextResponse.json({ message: "Internal server error" }, { status: 500 });
  }
}
