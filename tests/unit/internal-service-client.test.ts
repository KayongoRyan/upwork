import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { internalService } from "../../backend/src/lib/internalServiceClient.js";
import { config } from "../../backend/src/config.js";

const originalInternal = { ...config.internalService };

function fakeResponse(body: unknown = { ok: true }) {
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify(body),
  };
}

function headersOf(call: unknown[]): Record<string, string> {
  const [url, init] = call as [string, { headers: Record<string, string> }];
  expect(url).toContain(config.internalService.url);
  return init.headers;
}

describe("internal service request correlation", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    config.internalService.url = "http://internal.test:4010";
    config.internalService.key = "test-internal-key";
    fetchMock = vi.fn().mockResolvedValue(fakeResponse());
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    config.internalService.url = originalInternal.url;
    config.internalService.key = originalInternal.key;
    vi.unstubAllGlobals();
  });

  it("forwards the Express request id as x-request-id", async () => {
    await internalService.createJob(
      { type: "report.monthly-progress", payload: { projectId: "p1" } },
      { requestId: "req-123.abc:XYZ" },
    );

    expect(fetchMock).toHaveBeenCalledOnce();
    const headers = headersOf(fetchMock.mock.calls[0]);
    expect(headers["x-request-id"]).toBe("req-123.abc:XYZ");
    expect(headers["x-internal-service-key"]).toBe("test-internal-key");
    expect(headers.accept).toBe("application/json");
  });

  it("omits x-request-id when no request id is supplied", async () => {
    await internalService.createJob({ type: "report.monthly-progress", payload: {} });

    const headers = headersOf(fetchMock.mock.calls[0]);
    expect(headers).not.toHaveProperty("x-request-id");
    expect(headers["x-internal-service-key"]).toBe("test-internal-key");
  });

  it("does not put the request id in the request body", async () => {
    const body = { type: "report.monthly-progress", payload: { projectId: "p1" } };
    await internalService.createJob(body, { requestId: "req-body-check" });

    const [, init] = fetchMock.mock.calls[0] as [string, { body: string }];
    expect(JSON.parse(init.body)).toEqual(body);
    expect(init.body).not.toContain("req-body-check");
  });

  it("propagates request ids on GET requests too", async () => {
    await internalService.getJob("job_123", { requestId: "req-get" });

    const [url, init] = fetchMock.mock.calls[0] as [string, { headers: Record<string, string> }];
    expect(url).toBe("http://internal.test:4010/jobs/job_123");
    expect(init.headers["x-request-id"]).toBe("req-get");
  });
});
