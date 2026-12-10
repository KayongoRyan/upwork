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

/** BFF proxy: Express is the CPMIS API authority. */
export async function POST(request: Request) {
  const contentType = request.headers.get("content-type") ?? "";
  const isForm = contentType.includes("application/x-www-form-urlencoded") || contentType.includes("multipart/form-data");
  if (!isForm) {
    return proxyCpmisJson(request, "/api/v1/cpmis/auth/sign-in", { method: "POST" });
  }

  const form = await request.formData().catch(() => null);
  const body = {
    portal: String(form?.get("portal") ?? ""),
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

  const upstream = await proxyCpmisJson(request, "/api/v1/cpmis/auth/sign-in", { method: "POST", body });
  const data = (await upstream.clone().json().catch(() => null)) as { ok?: boolean; error?: string; redirectTo?: string } | null;

  if (upstream.ok && data?.ok) {
    const dest = new URL(String(data.redirectTo ?? base), origin);
    const res = NextResponse.redirect(dest, 303);
    for (const cookie of upstream.headers.getSetCookie?.() ?? []) res.headers.append("set-cookie", cookie);
    return res;
  }

  const loginUrl = new URL(`${base}/login`, origin);
  loginUrl.searchParams.set("error", String(data?.error ?? "Sign-in failed. Please try again."));
  if (body.email) loginUrl.searchParams.set("email", body.email);
  const res = NextResponse.redirect(loginUrl, 303);
  for (const cookie of upstream.headers.getSetCookie?.() ?? []) res.headers.append("set-cookie", cookie);
  return res;
}
