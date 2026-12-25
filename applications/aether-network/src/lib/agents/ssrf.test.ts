import { describe, expect, it } from "vitest";
import { assertSafeEndpointUrl, isBlockedIp } from "@/lib/agents/ssrf";

describe("SSRF endpoint validation", () => {
  it("should block loopback, RFC1918, and metadata addresses", () => {
    expect(isBlockedIp("127.0.0.1")).toBe(true);
    expect(isBlockedIp("10.0.0.8")).toBe(true);
    expect(isBlockedIp("172.16.1.1")).toBe(true);
    expect(isBlockedIp("192.168.1.20")).toBe(true);
    expect(isBlockedIp("169.254.169.254")).toBe(true);
    expect(isBlockedIp("::1")).toBe(true);
    expect(isBlockedIp("1.1.1.1")).toBe(false);
  });

  it("should reject HTTPS URLs that resolve to blocked addresses", async () => {
    await expect(assertSafeEndpointUrl("https://127.0.0.1/hook")).rejects.toThrow(
      /blocked/,
    );
    await expect(assertSafeEndpointUrl("https://192.168.0.10/hook")).rejects.toThrow(
      /blocked/,
    );
    await expect(
      assertSafeEndpointUrl("https://169.254.169.254/latest/meta-data"),
    ).rejects.toThrow(/blocked/);
    await expect(assertSafeEndpointUrl("https://localhost/hook")).rejects.toThrow(
      /not allowed/,
    );
  });

  it("should require HTTPS outside explicit local dev", async () => {
    const previous = process.env.NODE_ENV;
    const previousAllow = process.env.AETHER_ALLOW_HTTP_ENDPOINTS;
    process.env.NODE_ENV = "test";
    delete process.env.AETHER_ALLOW_HTTP_ENDPOINTS;
    await expect(assertSafeEndpointUrl("http://1.1.1.1/hook")).rejects.toThrow(
      /HTTPS/,
    );
    process.env.NODE_ENV = previous;
    if (previousAllow === undefined) {
      delete process.env.AETHER_ALLOW_HTTP_ENDPOINTS;
    } else {
      process.env.AETHER_ALLOW_HTTP_ENDPOINTS = previousAllow;
    }
  });

  it("should accept a public HTTPS endpoint", async () => {
    const parsed = await assertSafeEndpointUrl("https://1.1.1.1/a2a");
    expect(parsed.protocol).toBe("https:");
    expect(parsed.hostname).toBe("1.1.1.1");
  });
});
