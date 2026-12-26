import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const RULES = path.join(ROOT, "docker/prometheus/rules/cpmis-alerts.yml");
const PROM = path.join(ROOT, "docker/prometheus/prometheus.yml");
const AM = path.join(ROOT, "docker/alertmanager/alertmanager.yml");
const COMPOSE = path.join(ROOT, "docker-compose.yml");

function read(p: string) { return fs.readFileSync(p, "utf8"); }

function parseAlerts(yaml: string) {
  // Simple parser for our controlled rule file structure.
  const blocks = yaml.split(/\n\s+- alert: /g).slice(1);
  return blocks.map((b): { name: string; expr: string; for?: string; severity?: string; service?: string; labels: Record<string, string>; raw: string } => {
    const name = b.split("\n")[0].trim();
    const exprMatch = b.match(/\n\s+expr: \|([\s\S]*?)\n\s+for: /) || b.match(/\n\s+expr: ([^\n]+)\n/);
    const expr = exprMatch ? exprMatch[1].replace(/^[ ]{10}/gm, "").trim() : "";
    const forMatch = b.match(/\n\s+for: ([^\n]+)/);
    const sevMatch = b.match(/\n\s+severity: ([^\n]+)/);
    const svcMatch = b.match(/\n\s+service: ([^\n]+)/);
    const labelsBlock = b.match(/\n\s+labels:\n([\s\S]*?)\n\s+annotations:/);
    const labels: Record<string, string> = {};
    if (labelsBlock) {
      for (const m of labelsBlock[1].matchAll(/\n\s+([a-zA-Z0-9_]+): ([^\n]+)/g)) labels[m[1]] = m[2].trim();
    }
    return { name, expr, for: forMatch?.[1]?.trim(), severity: sevMatch?.[1]?.trim(), service: svcMatch?.[1]?.trim(), labels, raw: b };
  });
}

function parseInstrumentation() {
  const js = read(path.join(ROOT, "backend/src/lib/metrics.js"));
  const py = read(path.join(ROOT, "backend/internal_service/metrics.py"));
  const metrics = new Map();
  for (const m of js.matchAll(/name:\s*"([^"]+)"[\s\S]*?labelNames:\s*\[([^\]]*)\]/g)) {
    metrics.set(m[1], new Set([...m[2].matchAll(/"([^"]+)"/g)].map((x) => x[1])));
  }
  for (const m of py.matchAll(/(?:Counter|Histogram)\(\s*"([^"]+)"\s*,\s*"[^"]*"\s*,\s*\[([^\]]*)\]/g)) {
    metrics.set(m[1], new Set([...m[2].matchAll(/"([^"]+)"/g)].map((x) => x[1])));
  }
  metrics.set("up", new Set(["job", "instance", "service"]));
  return metrics;
}

function metricNamesFromExpr(expr: string) {
  const funcs = new Set(["sum","rate","histogram_quantile","increase","clamp_min","avg","min","max","count","by","le","and","or","unless","on","ignoring","group_left","group_right","offset","bool","vector"]);
  const names = [];
  for (const m of expr.matchAll(/\b([a-zA-Z_:][a-zA-Z0-9_:]*)\b/g)) {
    const name = m[1];
    if (funcs.has(name)) continue;
    if (name === "up" || name.startsWith("cpmis_")) names.push(name);
  }
  return names;
}

function resolveMetric(name: string, instrumentation: Map<string, Set<string>>) {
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

function extractLabelsFromExpr(expr: string, metricName: string) {
  const labels = new Set<string>();
  const selRe = new RegExp(String.raw`\b${metricName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\s*\{([^}]*)\}`, "g");
  for (const m of expr.matchAll(selRe)) {
    for (const lm of m[1].matchAll(/\b([a-zA-Z_][a-zA-Z0-9_]*)\s*(?:=|!=|=~|!~)/g)) labels.add(lm[1]);
  }
  for (const m of expr.matchAll(/\b(?:by|without)\s*\(([^)]*)\)/g)) {
    for (const lm of m[1].matchAll(/\b([a-zA-Z_][a-zA-Z0-9_]*)\b/g)) labels.add(lm[1]);
  }
  return labels;
}

describe("Alerting config (Phase 5.2.4)", () => {
  const rulesYaml = read(RULES);
  const alerts = parseAlerts(rulesYaml);
  const instrumentation = parseInstrumentation();

  it("defines the expected alerts", () => {
    const names = alerts.map((a) => a.name).sort();
    expect(names).toEqual([
      "CpmisApiHigh5xxErrorRateCritical",
      "CpmisApiHigh5xxErrorRateWarning",
      "CpmisApiHighP95LatencyWarning",
      "CpmisApiTargetDown",
      "CpmisInternalHigh5xxErrorRateWarning",
      "CpmisInternalHighP95LatencyWarning",
      "CpmisInternalTargetDown",
      "CpmisWorkerHeartbeatFailuresWarning",
      "CpmisWorkerMetricsTargetDown",
      "CpmisWorkerRepeatedJobFailuresWarning",
    ].sort());
  });

  it("all alerts have severity, service, summary, description, and for", () => {
    for (const a of alerts) {
      expect(["warning","critical"], `${a.name} severity`).toContain(a.severity);
      expect(typeof a.service).toBe("string");
      expect(a.service?.length, `${a.name} service`).toBeGreaterThan(0);
      expect(a.for, `${a.name} for`).toBeTruthy();
      expect(a.raw).toContain("summary:");
      expect(a.raw).toContain("description:");
    }
  });

  it("alert expressions reference real metrics and valid labels", () => {
    for (const a of alerts) {
      const names = [...new Set(metricNamesFromExpr(a.expr))];
      expect(names.length, `${a.name} has no metric`).toBeGreaterThan(0);
      for (const name of names) {
        const resolved = resolveMetric(name, instrumentation);
        expect(resolved, `${a.name} unknown metric ${name}`).not.toBeNull();
        const allowed = new Set(resolved?.labels);
        allowed.add("le");
        for (const label of extractLabelsFromExpr(a.expr, name)) {
          expect(allowed.has(label), `${a.name} label ${label} not allowed for ${name}`).toBe(true);
        }
      }
    }
  });

  it("ratio/latency alerts include low-traffic guards", () => {
    const guarded = [
      "CpmisApiHigh5xxErrorRateWarning",
      "CpmisApiHigh5xxErrorRateCritical",
      "CpmisApiHighP95LatencyWarning",
      "CpmisInternalHigh5xxErrorRateWarning",
      "CpmisInternalHighP95LatencyWarning",
    ];
    for (const name of guarded) {
      const a = alerts.find((x) => x.name === name);
      expect(a, name).toBeTruthy();
      expect(a?.expr).toContain("sum(rate(");
      expect(a?.expr).toMatch(/>\s*0\.(1|05)/);
    }
  });

  it("worker failure/heartbeat alerts use expected label values", () => {
    const failed = alerts.find((a) => a.name === "CpmisWorkerRepeatedJobFailuresWarning");
    expect(failed?.expr).toContain('outcome="failed"');
    expect(failed?.expr).toContain("increase(cpmis_worker_jobs_total");
    const hb = alerts.find((a) => a.name === "CpmisWorkerHeartbeatFailuresWarning");
    expect(hb?.expr).toContain('result="failure"');
    expect(hb?.expr).toContain("increase(cpmis_worker_heartbeats_total");
  });

  it("prometheus config references rules and alertmanager", () => {
    const prom = read(PROM);
    expect(prom).toContain("rule_files:");
    expect(prom).toContain("/etc/prometheus/rules/*.yml");
    expect(prom).toContain("alertmanagers:");
    expect(prom).toContain("alertmanager:9093");
    // preserve scrape jobs
    for (const job of ["cpmis-api", "cpmis-internal", "cpmis-worker"]) expect(prom).toContain(`job_name: ${job}`);
    expect(prom).toContain("credentials_file: /run/secrets/internal_service_key");
  });

  it("alertmanager config has routing/inhibition/secret file and no real creds", () => {
    const am = read(AM);
    expect(am).toContain("smtp_auth_password_file: /run/secrets/alertmanager_smtp_password");
    expect(am).toContain("receiver: cpmis-email-warning");
    expect(am).toContain("severity=\"critical\"");
    expect(am).toContain("severity=\"warning\"");
    expect(am).toContain("inhibit_rules:");
    expect(am).toContain("send_resolved: true");
    expect(am).toContain("ops@example.invalid"); // placeholder, not real
    expect(am).not.toMatch(/smtp_auth_password:\s+\S/);
  });

  it("compose wires alertmanager privately with required mounts/secret", () => {
    const compose = read(COMPOSE);
    expect(compose).toContain("prom/alertmanager:v0.27.0");
    expect(compose).toContain("127.0.0.1:9093:9093");
    expect(compose).toContain("./docker/alertmanager/alertmanager.yml:/etc/alertmanager/alertmanager.yml:ro");
    expect(compose).toContain("./docker/prometheus/rules:/etc/prometheus/rules:ro");
    expect(compose).toContain("alertmanager_data:/alertmanager");
    expect(compose).toContain("alertmanager_smtp_password:");
    expect(compose).toContain("file: ./secrets/alertmanager_smtp_password");
    const amBlock = compose.split("  alertmanager:")[1].split("\n  grafana:")[0];
    expect(amBlock).toContain("- backend-net");
    expect(amBlock).not.toContain("app-net");
  });
});
