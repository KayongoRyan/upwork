import { NextResponse } from "next/server";
import { proxyCpmisJson } from "@/lib/server/cpmis-api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const PORTAL_BASE: Record<string, string> = {
  administrator: "/admin",
  project_manager: "/pm",
  site_engineer: "/se",
  quantity_surveyor: "/qs",
};

export async function POST(request: Request) {
  const contentType = request.headers.get("content-type") ?? "";
  const isForm = contentType.includes("application/x-www-form-urlencoded") || contentType.includes("multipart/form-data");
  if (!isForm) {
    return proxyCpmisJson(request, "/api/v1/cpmis/auth/password-reset/request-otp");
  }

  const form = await request.formData().catch(() => null);
  const body = { portal: String(form?.get("portal") ?? ""), email: String(form?.get("email") ?? "").trim().toLowerCase() };
  const base = PORTAL_BASE[body.portal] ?? "/admin";
  const origin = (() => {
    const proto = request.headers.get("x-forwarded-proto") ?? "http";
    const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host");
    if (host) return `${proto}://${host}`;
    return new URL(request.url).origin;
  })();
  const upstream = await proxyCpmisJson(request, "/api/v1/cpmis/auth/password-reset/request-otp", { method: "POST", body });
  const data = (await upstream.clone().json().catch(() => null)) as any;
  const url = new URL(`${base}/login`, origin);
  if (upstream.ok && data?.ok) {
    url.searchParams.set("reset", "1");
    url.searchParams.set("step", "verify");
    if (data.challengeId) url.searchParams.set("challengeId", String(data.challengeId));
    if (data.expiresAt) url.searchParams.set("expiresAt", String(data.expiresAt));
    if (data.delivery) url.searchParams.set("delivery", String(data.delivery));
    if (data.demoOtp) url.searchParams.set("demoOtp", String(data.demoOtp));
    url.searchParams.set("email", body.email);
    if (data.message) url.searchParams.set("message", String(data.message));
  } else {
    url.searchParams.set("reset", "1");
    url.searchParams.set("error", String(data?.error ?? "Could not send reset code."));
    url.searchParams.set("email", body.email);
  }
  const res = NextResponse.redirect(url, 303);
  for (const cookie of upstream.headers.getSetCookie?.() ?? []) res.headers.append("set-cookie", cookie);
  return res;
}
