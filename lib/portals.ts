export const portals = [
  { id: "administrator", basePath: "/admin", home: "/admin", label: "Administrator portal" },
  { id: "project_manager", basePath: "/pm", home: "/pm", label: "Project manager portal" },
  { id: "site_engineer", basePath: "/se", home: "/se", label: "Site engineer portal" },
  { id: "quantity_surveyor", basePath: "/qs", home: "/qs", label: "Quantity surveyor portal" },
  { id: "vertexa", basePath: "/vertexa", home: "/vertexa", label: "Vertexa Group" },
] as const;

export type PortalId = (typeof portals)[number]["id"];

/** Portals that own a CPMIS workspace database (everything except the public site). */
export const cpmisPortalIds = [
  "administrator",
  "project_manager",
  "site_engineer",
  "quantity_surveyor",
] as const;
export type CpmisPortalId = (typeof cpmisPortalIds)[number];

export function portalById(id: PortalId) {
  return portals.find((portal) => portal.id === id) ?? portals[0];
}

export function portalForPath(pathname: string) {
  const path = pathname.split("?")[0]?.split("#")[0] ?? pathname;
  return (
    portals.find((item) => path === item.basePath || path.startsWith(`${item.basePath}/`)) ?? null
  );
}

/**
 * Resolves the CPMIS workspace for a request using the portal header set by proxy.ts.
 * The public site shares the root layout but has no workspace of its own.
 */
export function requestPortalFromHeaders(headers: Pick<Headers, "get">): CpmisPortalId {
  const raw = headers.get("x-cpmis-portal");
  return cpmisPortalIds.find((id) => id === raw) ?? "administrator";
}

/** Path-only portal URLs: all portals share one Next.js application origin. */
export function portalUrl(id: PortalId, path?: string) {
  return path ?? portalById(id).home;
}
