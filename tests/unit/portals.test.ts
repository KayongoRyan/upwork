import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { portalForPath, portalUrl, portals, requestPortalFromHeaders } from "@/lib/portals";
import { proxy } from "../../proxy";

describe("path-only portal routing", () => {
  it("maps every portal to its pathname home without ports", () => {
    expect(portals.map((p) => [p.id, p.home])).toEqual([
      ["administrator", "/admin"],
      ["project_manager", "/pm"],
      ["site_engineer", "/se"],
      ["quantity_surveyor", "/qs"],
      ["vertexa", "/vertexa"],
    ]);
    expect(portalUrl("project_manager")).toBe("/pm");
    expect(portalUrl("administrator", "/admin/settings")).toBe("/admin/settings");
    expect(portalUrl("quantity_surveyor", "/qs?tab=1")).toBe("/qs?tab=1");
  });

  it("resolves the owning portal from the pathname", () => {
    expect(portalForPath("/admin/projects")?.id).toBe("administrator");
    expect(portalForPath("/pm/projects")?.id).toBe("project_manager");
    expect(portalForPath("/se")?.id).toBe("site_engineer");
    expect(portalForPath("/qs/reports?x=1")?.id).toBe("quantity_surveyor");
    expect(portalForPath("/vertexa/inquiries")?.id).toBe("vertexa");
    expect(portalForPath("/administrator")).toBeNull();
    expect(portalForPath("/admin-portal")).toBeNull();
  });

  it("resolves the CPMIS workspace from the x-cpmis-portal header", () => {
    expect(requestPortalFromHeaders(new Headers({ "x-cpmis-portal": "project_manager" }))).toBe("project_manager");
    expect(requestPortalFromHeaders(new Headers({ "x-cpmis-portal": "site_engineer" }))).toBe("site_engineer");
    expect(requestPortalFromHeaders(new Headers({ "x-cpmis-portal": "quantity_surveyor" }))).toBe("quantity_surveyor");
    expect(requestPortalFromHeaders(new Headers({ "x-cpmis-portal": "vertexa" }))).toBe("administrator");
    expect(requestPortalFromHeaders(new Headers({ "x-cpmis-portal": "unknown" }))).toBe("administrator");
    expect(requestPortalFromHeaders(new Headers())).toBe("administrator");
  });
});

describe("proxy", () => {
  it("redirects / to /admin while preserving search params", () => {
    const response = proxy(new NextRequest("http://localhost:3000/?q=hello"));
    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe("http://localhost:3000/admin?q=hello");
  });

  it("sets the portal header for pathname-routed requests", () => {
    const response = proxy(new NextRequest("http://localhost:3000/pm/projects?q=site"));
    expect(response.status).toBe(200);
    expect(response.headers.get("x-middleware-request-x-cpmis-portal")).toBe("project_manager");
    expect(response.headers.get("x-middleware-request-x-cpmis-q")).toBe("site");
  });

  it("redirects unowned paths to /admin", () => {
    const response = proxy(new NextRequest("http://localhost:3000/unknown"));
    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe("http://localhost:3000/admin");
  });

  it("routes _next/data requests to the same portal as their page", () => {
    const response = proxy(new NextRequest("http://localhost:3000/_next/data/build-id/admin.json"));
    expect(response.status).toBe(200);
    expect(response.headers.get("x-middleware-request-x-cpmis-portal")).toBe("administrator");
  });
});
