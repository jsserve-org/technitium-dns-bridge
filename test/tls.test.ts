import { $ } from "bun";
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bridge, parseAllowUntrustedTls } from "../src/app";

test("untrusted Technitium TLS requires an explicit opt-in", () => {
  expect(parseAllowUntrustedTls()).toBe(false);
  expect(parseAllowUntrustedTls("false")).toBe(false);
  expect(parseAllowUntrustedTls(" TRUE ")).toBe(true);
  for (const value of ["", "yes", "1", "typo"]) {
    expect(() => parseAllowUntrustedTls(value)).toThrow("TECHNITIUM_ALLOW_UNTRUSTED_TLS");
  }
});

test("self-signed HTTPS is rejected by default and works for session and DNS calls when enabled", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bridge-tls-"));
  const key = join(dir, "key.pem");
  const cert = join(dir, "cert.pem");
  try {
    await $`openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=localhost -keyout ${key} -out ${cert}`.quiet();
    const paths: string[] = [];
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      tls: { cert: Bun.file(cert), key: Bun.file(key) },
      fetch(request) {
        paths.push(new URL(request.url).pathname);
        return Response.json({ status: "ok", response: { zones: [] } });
      },
    });
    try {
      const strict = bridge(upstream.url.origin);
      const optedIn = bridge(upstream.url.origin, "restricted", true);
      const request = () => new Request("http://bridge/api/v1/servers/localhost/zones", {
        headers: { "X-API-Key": "local-test" },
      });
      expect((await strict(request())).status).toBe(502);
      expect(paths).toEqual([]);
      const response = await optedIn(request());
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual([]);
      expect(paths).toEqual(["/api/user/session/get", "/api/zones/list"]);
    } finally {
      upstream.stop(true);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
