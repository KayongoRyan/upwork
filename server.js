const { createServer } = require("node:http");
const { parse } = require("node:url");

const dev = process.argv.includes("--dev");
process.env.NODE_ENV = dev ? "development" : "production";

const next = require("next");

// Preferred ports. Keep the ids and homes in sync with lib/portals.ts.
// If a port is taken, the next candidate is preferred + 10, then + 20, and so on.
const defaultPortals = [
  { id: "administrator", label: "Administrator", port: 3000, home: "/admin" },
  { id: "project_manager", label: "Project manager", port: 3001, home: "/pm" },
  { id: "site_engineer", label: "Site engineer", port: 3002, home: "/se" },
  { id: "quantity_surveyor", label: "Quantity surveyor", port: 3003, home: "/qs" },
  { id: "vertexa", label: "Vertexa Group", port: 3030, home: "/vertexa" },
];

function resolvePortalPort(portal) {
  const envKey = `CPMIS_PORT_${portal.id.toUpperCase()}`;
  const raw = process.env[envKey];
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : portal.port;
}

const portals = defaultPortals.map((portal) => ({ ...portal, port: resolvePortalPort(portal) }));

const hostname = process.env.HOST?.trim() || "localhost";
const bindHost = process.env.CPMIS_BIND_HOST?.trim() || process.env.BIND_HOST?.trim() || "";
const step = 10;
const attempts = 50;
const servers = new Set();
const app = next({ dev, hostname, turbopack: dev });
const handle = app.getRequestHandler();

app.prepare().then(() => {
  const upgrade = app.getUpgradeHandler();
  for (const portal of portals) bindPortal(portal, upgrade, 0);
});

let shuttingDown = false;
async function shutdown(signal = "signal") {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[server] shutdown start (${signal})`);
  const force = setTimeout(() => {
    console.error("[server] shutdown timeout, forcing exit");
    process.exit(1);
  }, 10_000);
  force.unref?.();
  await Promise.allSettled(
    Array.from(servers).map(
      (server) =>
        new Promise((resolve) => {
          try {
            server.close(() => resolve());
          } catch {
            resolve();
          }
        }),
    ),
  );
  try {
    if (typeof app.close === "function") await app.close();
  } catch (error) {
    console.error("[server] app close error", error);
  }
  clearTimeout(force);
  console.log("[server] shutdown complete");
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

function createPortalServer(upgrade) {
  const server = createServer((req, res) => {
    req.headers["x-cpmis-ports"] = JSON.stringify(global.__cpmisPorts ?? {});
    // A refresh aborts the in-flight page. Drop that request so the socket is
    // not left in CLOSE_WAIT. req "close" is the wrong signal: it also fires
    // when a GET has been read, which is before the response is written, and
    // destroying then truncates the page so the browser retries forever.
    res.on("close", () => {
      if (!res.writableFinished) req.destroy();
    });
    handle(req, res, parse(req.url, true));
  });
  server.keepAliveTimeout = 8_000;
  server.headersTimeout = 20_000;
  server.requestTimeout = 60_000;
  server.timeout = 60_000;
  server.on("upgrade", (req, socket, head) => {
    upgrade(req, socket, head).catch(() => socket.destroy());
  });
  servers.add(server);
  server.on("close", () => servers.delete(server));
  return server;
}

function announce(portal, port) {
  const current = global.__cpmisPorts ?? {};
  if (current[portal.id] === port) return;
  current[portal.id] = port;
  global.__cpmisPorts = current;
  const note = port === portal.port ? "" : ` (${portal.port} was in use)`;
  console.log(`${portal.label}  http://${hostname}:${port}${portal.home}${note}`);
}

function bindPortal(portal, upgrade, attempt) {
  if (attempt >= attempts) {
    const last = portal.port + (attempts - 1) * step;
    console.error(`${portal.label}  no free port from ${portal.port} to ${last}`);
    return;
  }

  const port = portal.port + attempt * step;
  const explicitHost = bindHost || (hostname === "0.0.0.0" || hostname === "::" ? hostname : "");

  // Container/all-interface mode: bind once on the requested host.
  if (explicitHost === "0.0.0.0" || explicitHost === "::") {
    const server = createPortalServer(upgrade);
    server.once("error", (error) => {
      if (error.code === "EADDRINUSE") {
        console.warn(`${portal.label}  ${port} is in use, trying ${port + step}`);
        bindPortal(portal, upgrade, attempt + 1);
        return;
      }
      console.error(error);
    });
    server.listen(port, explicitHost, () => announce(portal, port));
    return;
  }

  // Local dev default: bind IPv4 loopback and also try IPv6 loopback (Windows
  // localhost resolves to both). This preserves existing local behavior.
  const loopbackHost = explicitHost || "127.0.0.1";
  const v4 = createPortalServer(upgrade);
  v4.once("error", (error) => {
    if (error.code === "EADDRINUSE") {
      console.warn(`${portal.label}  ${port} is in use, trying ${port + step}`);
      bindPortal(portal, upgrade, attempt + 1);
      return;
    }
    console.error(error);
  });
  v4.listen(port, loopbackHost, () => {
    announce(portal, port);
    if (loopbackHost !== "127.0.0.1" && loopbackHost !== "localhost") return;
    const v6 = createPortalServer(upgrade);
    v6.once("error", (error) => {
      console.warn(`${portal.label}  IPv6 ${port} unavailable (${error.code})`);
    });
    v6.listen(port, "::1");
  });
}
