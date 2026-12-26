import { NextResponse, type NextRequest } from "next/server";
import { portalForPath } from "@/lib/portals";

function redirect(location: URL) {
  return new NextResponse(null, {
    status: 307,
    headers: { Location: location.toString() },
  });
}

function forward(request: NextRequest, portalId: string | null) {
  const headers = new Headers(request.headers);
  // Never trust client-supplied portal/query headers.
  headers.delete("x-cpmis-portal");
  headers.delete("x-cpmis-q");
  headers.set("x-cpmis-q", request.nextUrl.searchParams.get("q") ?? "");
  if (portalId) headers.set("x-cpmis-portal", portalId);
  return NextResponse.next({ request: { headers } });
}

export function proxy(request: NextRequest) {
  const { pathname, search } = request.nextUrl;

  if (pathname === "/") {
    return redirect(new URL(`/admin${search}`, request.nextUrl.origin));
  }

  // Next normalizes /_next/data/<buildId>/<page>.json to <page> before proxy runs,
  // so data requests are routed to the same portal as their page.
  const portal = portalForPath(pathname);
  if (!portal) {
    return redirect(new URL("/admin", request.nextUrl.origin));
  }

  return forward(request, portal.id);
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|api/).*)"],
};
