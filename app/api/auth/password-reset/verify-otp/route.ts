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
    return proxyCpmisJson(request, "/api/v1/cpmis/auth/password-reset/verify-otp");
  }

  const form = await request.formData().catch(() => null);
  const body = {
    portal: String(form?.get("portal") ?? ""),
    challengeId: String(form?.get("challengeId") ?? ""),
    otp: String(form?.get("otp") ?? ""),
    newPassword: String(form?.get("newPassword") ?? ""),
  };
  const base = PORTAL_BASE[body.portal] ?? "/admin";
  const origin = (() => {
    const proto = request.headers.get("x-forwarded-proto") ?? "http";
    const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host");
    if (host) return `${proto}://${host}`;
    return new URL(request.url).origin;
  })();
  const upstream = await proxyCpmisJson(request, "/api/v1/cpmis/auth/password-reset/verify-otp", { method: "POST", body });
  const data = (await upstream.clone().json().catch(() => null)) as any;
  const url = new URL(`${base}/login`, origin);
  if (upstream.ok && data?.ok) {
    url.searchParams.set("resetDone", "1");
    if (data.message) url.searchParams.set("message", String(data.message));
  } else {
    url.searchParams.set("reset", "1");
    url.searchParams.set("step", "verify");
    url.searchParams.set("challengeId", body.challengeId);
    url.searchParams.set("email", String(form?.get("email") ?? ""));
    url.searchParams.set("expiresAt", String(form?.get("expiresAt") ?? ""));
    url.searchParams.set("error", String(data?.error ?? "Could not reset password."));
  }
  const res = NextResponse.redirect(url, 303);
  for (const cookie of upstream.headers.getSetCookie?.() ?? []) res.headers.append("set-cookie", cookie);
  return res;
}
