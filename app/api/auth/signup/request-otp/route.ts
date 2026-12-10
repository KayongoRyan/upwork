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
    return proxyCpmisJson(request, "/api/v1/cpmis/auth/signup/request-otp");
  }

  const form = await request.formData().catch(() => null);
  const body = {
    portal: String(form?.get("portal") ?? ""),
    firstName: String(form?.get("firstName") ?? ""),
    lastName: String(form?.get("lastName") ?? ""),
    phone: String(form?.get("phone") ?? ""),
    email: String(form?.get("email") ?? ""),
    password: String(form?.get("password") ?? ""),
  };
  const base = PORTAL_BASE[body.portal] ?? "/admin";
  const origin = (() => {
    const proto = request.headers.get("x-forwarded-proto") ?? "http";
    const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host");
    if (host) return `${proto}://${host}`;
    return new URL(request.url).origin;
  })();
  const signupUrl = new URL(`${base}/signup`, origin);

  const upstream = await proxyCpmisJson(request, "/api/v1/cpmis/auth/signup/request-otp", { method: "POST", body });
  const data = (await upstream.clone().json().catch(() => null)) as any;

  if (upstream.ok && data?.ok && data?.challengeId) {
    signupUrl.searchParams.set("step", "otp");
    signupUrl.searchParams.set("challengeId", String(data.challengeId));
    signupUrl.searchParams.set("email", body.email);
    signupUrl.searchParams.set("phone", body.phone);
    if (data.expiresAt) signupUrl.searchParams.set("expiresAt", String(data.expiresAt));
    if (data.delivery) signupUrl.searchParams.set("delivery", String(data.delivery));
    if (data.demoOtp) signupUrl.searchParams.set("demoOtp", String(data.demoOtp));
    const res = NextResponse.redirect(signupUrl, 303);
    return res;
  }

  signupUrl.searchParams.set("error", String(data?.error ?? "Could not send verification code."));
  signupUrl.searchParams.set("firstName", body.firstName);
  signupUrl.searchParams.set("lastName", body.lastName);
  signupUrl.searchParams.set("phone", body.phone);
  signupUrl.searchParams.set("email", body.email);
  return NextResponse.redirect(signupUrl, 303);
}
