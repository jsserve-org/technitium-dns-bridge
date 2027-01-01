import { body, decodeSegment, empty } from "./http";
import { desec } from "./desec";
import { apply, create, initialChanges, patch, plan } from "./changes";
import { check, group, nameOf, newZoneName } from "./records";
import { ApiError, Technitium, type Zone } from "./technitium";

const server = {
  id: "localhost",
  type: "Server",
  daemon_type: "authoritative",
  version: "0.1.0",
  url: "/api/v1/servers/localhost",
  config_url: "/api/v1/servers/localhost/config",
  zones_url: "/api/v1/servers/localhost/zones{/zone}",
};

function summary(zone: Zone, dnssec = true) {
  const name = zone.name.toLowerCase() + ".";
  const serial = zone.soaSerial ?? 0;
  return {
    id: name,
    name,
    url: server.url + "/zones/" + name,
    kind: zone.type === "Primary" ? "Native" : "Slave",
    serial,
    account: "",
    masters: [],
    last_check: 0,
    notified_serial: 0,
    ...(dnssec && {
      edited_serial: serial,
      dnssec: zone.dnssecStatus?.startsWith("Signed") ?? false,
    }),
  };
}

function flag(params: URLSearchParams, key: string, fallback: boolean) {
  const value = params.get(key);
  if (value === null) return fallback;
  check(["true", "false", "1", "0"].includes(value), `Invalid ${key} flag`);
  return value === "true" || value === "1";
}

function detail(data: Awaited<ReturnType<Technitium["get"]>>, params: URLSearchParams) {
  const include = flag(params, "rrsets", true);
  const count = flag(params, "record_count", false);
  const name = params.get("rrset_name");
  const type = params.get("rrset_type")?.toUpperCase();
  check(!type || name, "rrset_type requires rrset_name");
  const owner = name ? nameOf(name, true) + "." : undefined;
  const records = group(data.records, flag(params, "include_disabled", true));
  const sets = [...records.values()].filter(
    (set) => (!owner || set.name === owner) && (!type || set.type === type),
  );
  return {
    ...summary(data.zone),
    api_rectify: false,
    presigned: false,
    nsec3narrow: false,
    nsec3param: "",
    soa_edit: "",
    soa_edit_api: "DEFAULT",
    master_tsig_key_ids: [],
    slave_tsig_key_ids: [],
    ...(include && { rrsets: sets }),
    ...(count && { record_count: sets.reduce((n, set) => n + set.records.length, 0) }),
  };
}

type ErrorMode = "normal" | "restricted";

// Leave time for aborting a slow session lookup before releasing an empty 403.
const rejectionDelayMs = 2_000;
const sessionTimeoutMs = rejectionDelayMs - 100;

async function forbidden(started: number) {
  const remaining = started + rejectionDelayMs - performance.now();
  if (remaining > 0) await Bun.sleep(Math.ceil(remaining));
  return new Response(null, { status: 403 });
}

export function parseErrorMode(value?: string): ErrorMode {
  const mode = value?.trim().toLowerCase() ?? "normal";
  if (mode !== "normal" && mode !== "restricted") {
    throw new Error("ERROR_MODE must be normal or restricted");
  }
  return mode;
}

export function parseAllowUntrustedTls(value?: string): boolean {
  const flag = value?.trim().toLowerCase() ?? "false";
  if (flag !== "true" && flag !== "false") {
    throw new Error("TECHNITIUM_ALLOW_UNTRUSTED_TLS must be true or false");
  }
  return flag === "true";
}

function jsonError(error: ApiError, isDesec: boolean) {
  if (!isDesec) return Response.json({ error: error.message }, { status: error.status });
  const status = [409, 422].includes(error.status) ? 400 : error.status;
  return Response.json(
    { detail: error.message },
    { status, headers: status === 401 ? { "WWW-Authenticate": "Token" } : {} },
  );
}

export function bridge(upstream: string, mode: ErrorMode = "normal", allowUntrustedTls = false) {
  const pending = new Map<string, Promise<void>>();

  // Keep read/modify/write operations for each zone in order within this process.
  async function exclusive(zone: string, operation: () => Promise<Response>) {
    const previous = pending.get(zone);
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    pending.set(zone, current);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (pending.get(zone) === current) pending.delete(zone);
    }
  }

  async function powerdns(request: Request, path: string, params: URLSearchParams, client: Technitium) {
    const method = request.method;
    if (method === "GET" && ["/api", "/api/v1", "/api/v1/servers", server.url].includes(path)) {
      if (mode === "normal") await client.checkSession();
      if (path === "/api") return Response.json([{ version: 1, url: "/api/v1" }]);
      return Response.json(path === server.url ? server : [server]);
    }

    if (path === server.url + "/zones") {
      if (method === "GET") {
        const filter = params.get("zone");
        const name = filter ? nameOf(filter) : undefined;
        const dnssec = flag(params, "dnssec", true);
        const zones = await client.list();
        return Response.json(
          zones.filter((z) => !name || z.name.toLowerCase() === name).map((z) => summary(z, dnssec)),
        );
      }
      if (method !== "POST") throw new ApiError(405, "Method not allowed");
      const input = await body(request, create);
      const zone = newZoneName(input.name);
      const changes = plan(zone, initialChanges(input));
      const responseParams = new URLSearchParams({ rrsets: String(flag(params, "rrsets", true)) });
      return exclusive(zone, async () => {
        await client.create(zone);
        try {
          await apply(client, zone, changes);
        } catch (error) {
          try {
            await client.delete(zone);
          } catch {
            throw new ApiError(502, "Initial records failed and the new zone could not be removed");
          }
          throw error;
        }
        return Response.json(detail(await client.get(zone), responseParams), { status: 201 });
      });
    }

    const match = /^\/api\/v1\/servers\/localhost\/zones\/([^/]+)$/.exec(path);
    if (!match) throw new ApiError(404, "Unknown endpoint");
    const zone = nameOf(decodeSegment(match[1]!));
    if (method === "GET") return Response.json(detail(await client.get(zone), params));
    if (method !== "PATCH" && method !== "DELETE") throw new ApiError(405, "Method not allowed");
    const input = method === "PATCH" ? await body(request, patch) : undefined;
    return exclusive(zone, async () => {
      const data = await client.get(zone);
      if (data.zone.type !== "Primary") throw new ApiError(403, "Secondary zones are read-only");
      if (input) await apply(client, zone, plan(zone, input.rrsets, data.records));
      else await client.delete(zone);
      return empty();
    });
  }

  return async (request: Request) => {
    const started = performance.now();
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/$/, "");
    const isHealth = request.method === "GET" && path === "/healthz";
    if (isHealth && mode === "normal") return Response.json({ status: "ok" });
    const isDesec = path === "/api/v1/domains" || path.startsWith("/api/v1/domains/");
    const token =
      isDesec || (isHealth && request.headers.has("Authorization"))
        ? /^Token\s+([^\s,]+)$/i.exec(request.headers.get("Authorization") ?? "")?.[1]
        : request.headers.get("X-API-Key")?.trim();
    if (!token) {
      if (mode === "restricted") return forbidden(started);
      const message = isDesec ? "Expected Authorization with a Token credential" : "Missing X-API-Key";
      return jsonError(new ApiError(401, message), isDesec);
    }
    const client = new Technitium(upstream, token, allowUntrustedTls);
    // Local route and validation errors can occur before a DNS operation authenticates the caller.
    if (mode === "restricted") {
      try {
        await client.checkSession(sessionTimeoutMs);
      } catch {
        return forbidden(started);
      }
      if (isHealth) return Response.json({ status: "ok" });
    }
    try {
      return isDesec
        ? await desec(request, path, url.searchParams, client, exclusive)
        : await powerdns(request, path, url.searchParams, client);
    } catch (error) {
      if (error instanceof ApiError) {
        if (mode === "restricted" && error.status === 401) return forbidden(started);
        return jsonError(error, isDesec);
      }
      console.error("Unexpected bridge error", error instanceof Error ? error.name : "Unknown");
      return jsonError(new ApiError(500, "Internal bridge error"), isDesec);
    }
  };
}
