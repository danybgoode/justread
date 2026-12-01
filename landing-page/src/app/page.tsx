import { redirect } from "next/navigation";

// The landing page retired on 2026-12-01: sign-up, sign-in and the product live at panfleto.com.mx. This
// service now only answers APIs (/api/mcp, /api/accounts/*, the legacy /api/register); Caddy already sends
// people elsewhere, this covers a direct hit on the container.
export default function Home() {
  redirect("https://panfleto.com.mx/");
}
