const DEFAULT_DEV_API_URL = "http://localhost:4000";

/**
 * Only for private, non-public API links (e.g. the internal `api:4000` Docker network).
 * Public/Vercel deployments must use HTTPS and leave this unset.
 */
export function allowsInsecureServerApiUrl(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CPMIS_ALLOW_INSECURE_API_URL === "true";
}

export function assertProductionHttpsApiUrl(url: string, env: NodeJS.ProcessEnv = process.env): void {
  if (env.NODE_ENV !== "production" || allowsInsecureServerApiUrl(env)) return;
  if (!url.startsWith("https://")) {
    throw new Error(
      "CPMIS_API_URL/VERTEXA_API_URL must use https:// in production (or set CPMIS_ALLOW_INSECURE_API_URL=true for a private network).",
    );
  }
}

/** Resolves the server-side Express API base URL. Never exposed to the browser. */
export function resolveServerApiUrl(env: NodeJS.ProcessEnv = process.env): string {
  const configured = (env.CPMIS_API_URL?.trim() || env.VERTEXA_API_URL?.trim() || "").replace(/\/+$/, "");
  if (configured) {
    assertProductionHttpsApiUrl(configured, env);
    return configured;
  }
  if (env.NODE_ENV !== "production") return DEFAULT_DEV_API_URL;
  throw new Error("CPMIS_API_URL or VERTEXA_API_URL must be configured in production.");
}
