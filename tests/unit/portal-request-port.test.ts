import { describe, expect, it } from "vitest";
import { requestPortFromHeaders } from "@/lib/portals";

describe("requestPortFromHeaders", () => {
  it("uses the app listener port when the forwarded host uses a different external port", () => {
    const headers = new Headers({
      host: "localhost:3010",
      "x-forwarded-host": "forwarded.example",
      "x-forwarded-port": "3010",
      "x-cpmis-local-port": "3001",
    });

    expect(requestPortFromHeaders(headers)).toBe(3001);
  });

  it("falls back to a port in the forwarded host or forwarded port", () => {
    expect(requestPortFromHeaders(new Headers({ "x-forwarded-host": "forwarded.example:3003" }))).toBe(3003);
    expect(requestPortFromHeaders(new Headers({ "x-forwarded-port": "3030" }))).toBe(3030);
  });

  it("ignores invalid ports", () => {
    expect(requestPortFromHeaders(new Headers({ "x-cpmis-local-port": "70000", host: "forwarded.example" }))).toBeNull();
  });
});
