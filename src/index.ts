import { bridge, parseAllowUntrustedTls, parseErrorMode } from "./app";

const base = Bun.env.TECHNITIUM_URL?.trim();
if (!base) throw new Error("Missing TECHNITIUM_URL");
const upstream = new URL(base);
if (
  !["http:", "https:"].includes(upstream.protocol) ||
  upstream.username ||
  upstream.password ||
  upstream.hash ||
  upstream.search
) {
  throw new Error("Set TECHNITIUM_URL to the base HTTP(S) URL without credentials, query or fragment");
}
const allowUntrustedTls = parseAllowUntrustedTls(Bun.env.TECHNITIUM_ALLOW_UNTRUSTED_TLS);
if (allowUntrustedTls && upstream.protocol === "https:") {
  console.warn("Warning: TLS certificate verification is disabled for Technitium");
}
const port = Number(Bun.env.PORT ?? 8081);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid PORT");
const server = Bun.serve({
  hostname: Bun.env.HOST ?? "127.0.0.1",
  port,
  maxRequestBodySize: 2 * 1024 * 1024,
  idleTimeout: 60,
  fetch: bridge(upstream.href.replace(/\/$/, ""), parseErrorMode(Bun.env.ERROR_MODE), allowUntrustedTls),
});
console.log(`PowerDNS and deSEC bridge listening on ${server.url}api/v1`);
