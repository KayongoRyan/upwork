const { createServer } = require("node:http");
const { parse } = require("node:url");

const dev = process.argv.includes("--dev");
process.env.NODE_ENV = dev ? "development" : "production";

// Keep these redaction rules aligned with backend/src/lib/logger.ts.
const REDACTED = "[REDACTED]";
const SENSITIVE_FREEFORM = /(\b(?:password|passwd|pwd|otp|token|secret|api[-_]?key|authorization|cookie|session|access[-_]?token|refresh[-_]?token|client[-_]?secret|credential|email|phone|mobile|reset[-_]?code|verification[-_]?code|one[-_]?time[-_]?code)\b(?:["'])?\s*[:=]\s*)["']?(.+?)["']?(?=\s*(?:[,;}\]\n]|$))/gi;
const QUERY_URL = /(?<![A-Za-z0-9_:/])(?:https?:\/\/|\/)[^\s'"<>]*[?#][^\s'"<>]*/g;

function sanitizeUrl(value) {
  const text = String(value ?? "");
  try {
    const url = new URL(text, "http://local.invalid");
    return /^https?:\/\//i.test(text) ? `${url.origin}${url.pathname}` : url.pathname;
  } catch {
    return text.split("?")[0].split("#")[0];
  }
}

function sanitizeText(value) {
  let text = String(value ?? "");
  if (/mongodb(\+srv)?:\/\//i.test(text)) {
    text = text.replace(/\/\/([^@/\s]+)@/g, "//[REDACTED]@");
    text = text.replace(/(mongodb(?:\+srv)?:\/\/[^\s?#]*)[?#][^\s]*/gi, "$1");
  }
  text = text.replace(QUERY_URL, (match) => sanitizeUrl(match));
  return text.replace(SENSITIVE_FREEFORM, (_m, key) => `${key}${REDACTED}`);
}

function sanitizeStack(value) {
  if (!value) return undefined;
  const out = sanitizeText(value);
  return out.length > 8192 ? `${out.slice(0, 8192)}…` : out;
}

function logError(label, error, extra) {
  const payload = {
    ...(extra ?? {}),
    message: sanitizeText(error?.message ?? error),
  };
  if (dev && error?.stack) payload.stack = sanitizeStack(error.stack);
  console.error(label, payload);
}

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
// Next's hostname option is used for URL generation/internal behavior; binding is
// controlled by server.listen() below. Do not pass a wildcard bind address here.
const nextHostname = hostname === "0.0.0.0" || hostname === "::" ? "localhost" : hostname;
const app = next({ dev, hostname: nextHostname, turbopack: dev });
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
    logError("[server] app close error", error);
  }
  clearTimeout(force);
  console.log("[server] shutdown complete");
  process.exit(0);
}

process.on("unhandledRejection", (err) => logError("[server] unhandledRejection", err));
process.on("uncaughtException", (err) => logError("[server] uncaughtException", err));
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

function createPortalServer(upgrade) {
  const server = createServer((req, res) => {
    req.headers["x-cpmis-ports"] = JSON.stringify(global.__cpmisPorts ?? {});
    req.headers["x-cpmis-local-port"] = String(req.socket.localPort);
    // A refresh aborts the in-flight page. Drop that request so the socket is
    // not left in CLOSE_WAIT. req "close" is the wrong signal: it also fires
    // when a GET has been read, which is before the response is written, and
    // destroying then truncates the page so the browser retries forever.
    res.on("close", () => {
      if (!res.writableFinished) req.destroy();
    });
    Promise.resolve(handle(req, res, parse(req.url, true))).catch((error) => {
      logError("[server] request handler error", error, {
        method: req.method,
        url: sanitizeUrl(req.url || ""),
        host: req.headers.host,
      });
      if (!res.headersSent && !res.writableEnded) {
        res.statusCode = 500;
        res.setHeader("content-type", "text/plain; charset=utf-8");
        res.end("Internal Server Error");
      } else {
        try { res.destroy(); } catch {}
      }
    });
  });
  // Disable HTTP keep-alive. Docker Desktop (Windows) port-forwarded connections
  // can break SSR page responses (host access returned 500) while the same routes
  // work over Docker network/internal container access.
  server.keepAliveTimeout = 0;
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
      logError(`${portal.label}  server error`, error);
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
    logError(`${portal.label}  server error`, error);
  });
  v4.listen(port, loopbackHost, () => announce(portal, port));

  const v6 = createPortalServer(upgrade);
  v6.on("error", (error) => {
    if (error.code === "EADDRINUSE" || error.code === "EAFNOSUPPORT" || error.code === "EADDRNOTAVAIL") return;
    logError(`${portal.label}  server error`, error);
  });
  v6.listen(port, "::1");
}






