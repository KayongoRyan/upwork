export const portals = [
  { id: "administrator", port: 3000, basePath: "/admin", home: "/admin", label: "Administrator portal" },
  { id: "project_manager", port: 3001, basePath: "/pm", home: "/pm", label: "Project manager portal" },
  { id: "site_engineer", port: 3002, basePath: "/se", home: "/se", label: "Site engineer portal" },
  { id: "quantity_surveyor", port: 3003, basePath: "/qs", home: "/qs", label: "Quantity surveyor portal" },
  { id: "vertexa", port: 3030, basePath: "/vertexa", home: "/vertexa", label: "Vertexa Group" },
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

export type BoundPorts = Record<PortalId, number>;

declare global {
  var __cpmisPorts: Partial<BoundPorts> | undefined;
}

function validPort(value: string | null) {
  if (!value) return null;
  const first = value.split(",")[0]?.trim() ?? "";
  if (!/^\d+$/.test(first)) return null;
  const port = Number(first);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
}

export function requestPortFromHeaders(headers: Pick<Headers, "get">) {
  const localPort = validPort(headers.get("x-cpmis-local-port"));
  if (localPort !== null) return localPort;

  for (const host of [headers.get("x-forwarded-host"), headers.get("host")]) {
    const match = host?.split(",")[0]?.trim().match(/:(\d+)$/);
    if (match) {
      const port = validPort(match[1]);
      if (port !== null) return port;
    }
  }

  return validPort(headers.get("x-forwarded-port"));
}

let clientPorts: Partial<BoundPorts> = {};

/** Called from the root layout so client links use the ports the server actually bound. */
export function registerClientPorts(ports: Partial<BoundPorts>) {
  clientPorts = ports;
}

function livePorts(): Partial<BoundPorts> {
  if (typeof window === "undefined") return globalThis.__cpmisPorts ?? {};
  return clientPorts;
}

export function activePort(id: PortalId) {
  return livePorts()[id] ?? portals.find((portal) => portal.id === id)!.port;
}

export function readBoundPorts(): BoundPorts {
  return {
    administrator: activePort("administrator"),
    project_manager: activePort("project_manager"),
    site_engineer: activePort("site_engineer"),
    quantity_surveyor: activePort("quantity_surveyor"),
    vertexa: activePort("vertexa"),
  };
}

function withActivePort<T extends { id: PortalId; port: number }>(portal: T) {
  return { ...portal, port: activePort(portal.id) };
}

export function portalById(id: PortalId) {
  return withActivePort(portals.find((portal) => portal.id === id) ?? portals[0]);
}

export function portalByPort(port: number) {
  const portal = portals.find((item) => activePort(item.id) === port);
  return portal ? withActivePort(portal) : null;
}

export function portalForPath(pathname: string) {
  const path = pathname.split("?")[0]?.split("#")[0] ?? pathname;
  const portal = portals.find((item) => path === item.basePath || path.startsWith(`${item.basePath}/`));
  return portal ? withActivePort(portal) : null;
}

export function portalUrl(id: PortalId, path?: string) {
  const portal = portalById(id);
  return `http://localhost:${portal.port}${path ?? portal.home}`;
}
