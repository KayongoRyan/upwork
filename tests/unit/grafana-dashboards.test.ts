import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const DASH_DIR = path.join(ROOT, "docker/grafana/dashboards");
const DS_PATH = path.join(ROOT, "docker/grafana/provisioning/datasources/prometheus.yml");
const PROVIDER_PATH = path.join(ROOT, "docker/grafana/provisioning/dashboards/dashboards.yml");
const COMPOSE_PATH = path.join(ROOT, "docker-compose.yml");

function read(file: string) {
  return fs.readFileSync(file, "utf8");
}

function listDashboards() {
  return fs.readdirSync(DASH_DIR).filter((f) => f.endsWith(".json")).sort();
}

function extractExprs(obj: unknown, out: string[] = []): string[] {
  if (Array.isArray(obj)) {
    for (const v of obj) extractExprs(v, out);
    return out;
  }
  if (obj && typeof obj === "object") {
    for (const [k, v] of Object.entries(obj)) {
      if (k === "expr" && typeof v === "string") out.push(v);
      else extractExprs(v, out);
    }
  }
  return out;
}

function metricNamesFromExpr(expr: string) {
  // capture metric names (Prometheus identifier) that are not function keywords
  const funcs = new Set([
    "sum","rate","histogram_quantile","increase","clamp_min","avg","min","max","count","by","le","and","or","unless","on","ignoring","group_left","group_right","offset","bool"
  ]);
  const names = [];
  for (const m of expr.matchAll(/\b([a-zA-Z_:][a-zA-Z0-9_:]*)\b/g)) {
    const name = m[1];
    if (funcs.has(name)) continue;
    if (/^[0-9]+$/.test(name)) continue;
    // skip label values/keywords in obvious positions by keeping only known metric-like names
    if (name === "up" || name.startsWith("cpmis_")) names.push(name);
  }
  return names;
}

function parseInstrumentation() {
  const js = read(path.join(ROOT, "backend/src/lib/metrics.js"));
  const py = read(path.join(ROOT, "backend/internal_service/metrics.py"));
  const metrics = new Map(); // name -> Set(labels)

  // JS: name: "..." ... labelNames: ["a","b"]
  for (const m of js.matchAll(/name:\s*"([^"]+)"[\s\S]*?labelNames:\s*\[([^\]]*)\]/g)) {
    const name = m[1];
    const labels = [...m[2].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
    metrics.set(name, new Set(labels));
  }
  // Python: Counter("name", "...", ["a","b"]) / Histogram(...)
  for (const m of py.matchAll(/(?:Counter|Histogram)\(\s*"([^"]+)"\s*,\s*"[^"]*"\s*,\s*\[([^\]]*)\]/g)) {
    const name = m[1];
    const labels = [...m[2].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
    metrics.set(name, new Set(labels));
  }
  // built-in
  metrics.set("up", new Set(["job", "instance", "service"]));
  return metrics;
}

function extractLabelsFromExpr(expr: string, metricName: string) {
  const labels = new Set();
  // selector labels: metric{a="b",c=~"d"}
  const selRe = new RegExp(String.raw`\b${metricName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\s*\{([^}]*)\}`, "g");
  for (const m of expr.matchAll(selRe)) {
    const inside = m[1];
    for (const lm of inside.matchAll(/\b([a-zA-Z_][a-zA-Z0-9_]*)\s*(?:=|!=|=~|!~)/g)) labels.add(lm[1]);
  }
  // by(...) / without(...) groupings
  for (const m of expr.matchAll(/\b(?:by|without)\s*\(([^)]*)\)/g)) {
    for (const lm of m[1].matchAll(/\b([a-zA-Z_][a-zA-Z0-9_]*)\b/g)) labels.add(lm[1]);
  }
  return labels;
}

describe("Grafana dashboards/provisioning", () => {
  const dashboardFiles = listDashboards();
  const dashboards = dashboardFiles.map((f) => ({ file: f, json: JSON.parse(read(path.join(DASH_DIR, f))) }));
  const instrumentation = parseInstrumentation();

  it("has the four expected provisioned dashboards", () => {
    expect(dashboardFiles).toEqual([
      "cpmis-api.json",
      "cpmis-internal-service.json",
      "cpmis-service-health.json",
      "cpmis-worker.json",
    ]);
  });

  it("dashboard UIDs are unique and present", () => {
    const uids = dashboards.map((d) => d.json.uid);
    expect(uids.every((u) => typeof u === "string" && u.length > 0)).toBe(true);
    expect(new Set(uids).size).toBe(uids.length);
  });

  it("panel IDs are unique within each dashboard and panels have titles/descriptions", () => {
    for (const d of dashboards) {
      const panels = d.json.panels || [];
      expect(panels.length).toBeGreaterThan(0);
      const ids = panels.map((p: { id: number }) => p.id);
      expect(new Set(ids).size).toBe(ids.length);
      for (const p of panels) {
        expect(typeof p.title).toBe("string");
        expect(p.title.length).toBeGreaterThan(0);
        expect(typeof p.description).toBe("string");
        expect(p.description.length).toBeGreaterThan(0);
      }
    }
  });

  it("all panels reference the provisioned Prometheus datasource UID", () => {
    for (const d of dashboards) {
      for (const p of d.json.panels || []) {
        expect(p.datasource).toEqual({ type: "prometheus", uid: "cpmis-prometheus" });
      }
    }
  });

  function resolveMetric(name: string) {
    if (instrumentation.has(name)) return { base: name, labels: new Set(instrumentation.get(name)) };
    for (const suffix of ["_bucket", "_sum", "_count"]) {
      if (name.endsWith(suffix)) {
        const base = name.slice(0, -suffix.length);
        if (instrumentation.has(base)) {
          const labels = new Set(instrumentation.get(base));
          if (suffix === "_bucket") labels.add("le");
          return { base, labels };
        }
      }
    }
    return null;
  }

  it("referenced metric names exist in actual instrumentation (or Prometheus built-in)", () => {
    for (const d of dashboards) {
      const exprs = extractExprs(d.json);
      expect(exprs.length).toBeGreaterThan(0);
      for (const expr of exprs) {
        const names = metricNamesFromExpr(expr);
        expect(names.length, `no metric name found in: ${expr}`).toBeGreaterThan(0);
        for (const name of names) {
          expect(resolveMetric(name), `unknown metric ${name} in ${d.file}: ${expr}`).not.toBeNull();
        }
      }
    }
  });

  it("PromQL label names match instrumentation labels", () => {
    for (const d of dashboards) {
      const exprs = extractExprs(d.json);
      for (const expr of exprs) {
        const names = [...new Set(metricNamesFromExpr(expr))];
        for (const name of names) {
          const resolved = resolveMetric(name);
          expect(resolved, `unknown metric ${name} in ${d.file}`).not.toBeNull();
          const allowed = new Set(resolved?.labels);
          // allow le for histogram quantile by() patterns
          allowed.add("le");
          const used = extractLabelsFromExpr(expr, name);
          for (const label of used) {
            expect(allowed.has(label), `label ${label} not allowed for ${name} in ${d.file}: ${expr}`).toBe(true);
          }
        }
      }
    }
  });

  it("datasource provisioning is valid and private/server-side", () => {
    const ds = read(DS_PATH);
    expect(ds).toContain("uid: cpmis-prometheus");
    expect(ds).toContain("type: prometheus");
    expect(ds).toContain("access: proxy");
    expect(ds).toContain("url: http://prometheus:9090");
    expect(ds).toContain("isDefault: true");
    expect(ds).not.toMatch(/password|token|secret/i);
  });

  it("dashboard provider points at the mounted dashboards path", () => {
    const provider = read(PROVIDER_PATH);
    expect(provider).toContain("path: /var/lib/grafana/dashboards");
    expect(provider).toContain("folder: CPMIS");
    expect(fs.existsSync(path.join(ROOT, "docker/grafana/dashboards"))).toBe(true);
    expect(fs.existsSync(DS_PATH)).toBe(true);
    expect(fs.existsSync(PROVIDER_PATH)).toBe(true);
  });

  it("Prometheus scrape job names match dashboard health filters", () => {
    const prom = read(path.join(ROOT, "docker/prometheus/prometheus.yml"));
    for (const job of ["cpmis-api", "cpmis-internal", "cpmis-worker"]) {
      expect(prom).toContain(`job_name: ${job}`);
    }
    const health = dashboards.find((d) => d.json.uid === "cpmis-service-health");
    const exprs = extractExprs(health?.json).join("\n");
    for (const job of ["cpmis-api", "cpmis-internal", "cpmis-worker"]) {
      expect(exprs).toContain(job);
    }
  });

  it("compose wiring keeps Grafana private and provisioned", () => {
    const compose = read(COMPOSE_PATH);
    expect(compose).toContain("grafana/grafana:");
    expect(compose).toContain("127.0.0.1:3005:3000");
    expect(compose).toContain("GF_SECURITY_ADMIN_PASSWORD__FILE: /run/secrets/grafana_admin_password");
    expect(compose).toContain('GF_AUTH_ANONYMOUS_ENABLED: "false"');
    expect(compose).toContain("./docker/grafana/provisioning:/etc/grafana/provisioning:ro");
    expect(compose).toContain("./docker/grafana/dashboards:/var/lib/grafana/dashboards:ro");
    expect(compose).toContain("grafana_data:/var/lib/grafana");
    expect(compose).toContain("grafana_admin_password:");
    expect(compose).toContain("file: ./secrets/grafana_admin_password");
    // only backend-net for grafana service block
    const grafanaBlock = compose.split("  grafana:")[1].split("\nvolumes:")[0];
    expect(grafanaBlock).toContain("- backend-net");
    expect(grafanaBlock).not.toContain("app-net");
  });
});
