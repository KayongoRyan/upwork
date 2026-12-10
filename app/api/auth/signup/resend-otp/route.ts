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
    return proxyCpmisJson(request, "/api/v1/cpmis/auth/signup/resend-otp");
  }

  const form = await request.formData().catch(() => null);
  const body = {
    portal: String(form?.get("portal") ?? ""),
    challengeId: String(form?.get("challengeId") ?? ""),
  };
  const base = PORTAL_BASE[body.portal] ?? "/admin";
  const origin = (() => {
    const proto = request.headers.get("x-forwarded-proto") ?? "http";
    const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host");
    if (host) return `${proto}://${host}`;
    return new URL(request.url).origin;
  })();
  const signupUrl = new URL(`${base}/signup`, origin);
  signupUrl.searchParams.set("step", "otp");
  signupUrl.searchParams.set("challengeId", body.challengeId);
  signupUrl.searchParams.set("email", String(form?.get("email") ?? ""));
  signupUrl.searchParams.set("phone", String(form?.get("phone") ?? ""));

  const upstream = await proxyCpmisJson(request, "/api/v1/cpmis/auth/signup/resend-otp", { method: "POST", body });
  const data = (await upstream.clone().json().catch(() => null)) as any;
  if (upstream.ok && data?.ok) {
    if (data.expiresAt) signupUrl.searchParams.set("expiresAt", String(data.expiresAt));
    if (data.delivery) signupUrl.searchParams.set("delivery", String(data.delivery));
    if (data.demoOtp) signupUrl.searchParams.set("demoOtp", String(data.demoOtp));
    signupUrl.searchParams.set("resent", "1");
    return NextResponse.redirect(signupUrl, 303);
  }
  if (form?.get("expiresAt")) signupUrl.searchParams.set("expiresAt", String(form?.get("expiresAt")));
  signupUrl.searchParams.set("error", String(data?.error ?? "Could not resend verification code."));
  return NextResponse.redirect(signupUrl, 303);
}
