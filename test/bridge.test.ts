import { afterEach, expect, test } from "bun:test";
import { bridge, parseErrorMode } from "../src/app";
import { encode, group, nameOf } from "../src/records";

const servers: { stop(force: boolean): void }[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

const zone = { name: "example.test", type: "Primary", soaSerial: 7, dnssecStatus: "Unsigned" };
const address = {
  name: "www.example.test",
  type: "A",
  ttl: 300,
  disabled: false,
  rData: { ipAddress: "192.0.2.1" },
};
const ok = { status: "ok", response: { zone, records: [address] } };
const root = "/api/v1/servers/localhost/zones";
const path = root + "/example.test.";

function setup(...replies: unknown[]) {
  const requests: { path: string; payload: string; auth: string | null }[] = [];
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      requests.push({
        path: new URL(req.url).pathname + new URL(req.url).search,
        payload: await req.text(),
        auth: req.headers.get("authorization"),
      });
      const reply = replies.shift() ?? { status: "ok" };
      return reply instanceof Response ? reply : Response.json(reply);
    },
  });
  servers.push(upstream);
  const fetch = bridge(upstream.url.origin);
  function call(url: string, method = "GET", body?: unknown, key = "key") {
    return fetch(
      new Request("http://bridge" + url, {
        method,
        headers: { "X-API-Key": key },
        body: JSON.stringify(body),
      }),
    );
  }
  function desec(suffix: string, method = "GET", body?: unknown, token = "deSEC-key") {
    return fetch(
      new Request("http://bridge/api/v1/domains/" + suffix, {
        method,
        headers: { Authorization: "Token " + token },
        body: JSON.stringify(body),
      }),
    );
  }
  return { requests, call, desec, restricted: bridge(upstream.url.origin, "restricted") };
}

const replace = {
  name: "www.example.test.",
  type: "A",
  ttl: 60,
  changetype: "REPLACE",
  records: [{ content: "192.0.2.2" }],
};
const remove = { name: replace.name, type: "A", changetype: "DELETE" };

const rrsets = "example.test/rrsets/";

test("error mode defaults to normal and rejects unknown settings", () => {
  expect(parseErrorMode()).toBe("normal");
  expect(parseErrorMode("Normal")).toBe("normal");
  expect(parseErrorMode(" RESTRICTED ")).toBe("restricted");
  expect(() => parseErrorMode("typo")).toThrow("ERROR_MODE");
});

test("normal mode keeps JSON errors for callers without keys", async () => {
  const { call } = setup();
  const pdns = await call("/unknown", "GET", undefined, "");
  expect(pdns.status).toBe(401);
  expect(await pdns.json()).toEqual({ error: "Missing X-API-Key" });
  const domains = await call("/api/v1/domains/example.test/unknown");
  expect(domains.status).toBe(401);
  expect(await domains.json()).toEqual({ detail: "Expected Authorization with a Token credential" });
});

test("restricted mode hides routes and validation errors from anonymous callers", async () => {
  const { restricted, requests } = setup();
  const urls = [
    "/healthz",
    "/healthz/",
    "/unknown",
    path,
    "/api/v1/domains/",
    "/api/v1/domains/example.test/unknown",
  ];
  const responses = await Promise.all(urls.map((url) => restricted(new Request("http://bridge" + url))));
  for (const response of responses) {
    expect(response.status).toBe(403);
    expect(response.headers.has("content-type")).toBe(false);
    expect(response.headers.has("www-authenticate")).toBe(false);
    expect(await response.text()).toBe("");
  }
  expect(requests).toHaveLength(0);
});

test("restricted failures share a deadline while verified requests finish immediately", async () => {
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const auth = request.headers.get("authorization");
      if (auth === "Bearer slow") await Bun.sleep(3_000);
      if (auth === "Bearer outage") return new Response(null, { status: 503 });
      return Response.json({ status: auth === "Bearer rejected" ? "invalid-token" : "ok" });
    },
  });
  servers.push(upstream);
  const handle = bridge(upstream.url.origin, "restricted");
  const results = await Promise.all(["", "rejected", "outage", "slow", "valid"].map(async (key) => {
    const request = new Request("http://bridge/healthz", { headers: { "X-API-Key": key } });
    const start = performance.now();
    const response = await handle(request);
    return { key, response, elapsed: performance.now() - start };
  }));
  for (const { key, response, elapsed } of results) {
    if (key === "valid") {
      expect(response.status).toBe(200);
      expect(elapsed).toBeLessThan(1_500);
    } else {
      expect(response.status).toBe(403);
      expect(await response.text()).toBe("");
      expect(elapsed).toBeGreaterThanOrEqual(1_950);
      expect(elapsed).toBeLessThan(2_500);
    }
  }
});

test("restricted health checks require Technitium verification with either API header", async () => {
  const { restricted, requests } = setup(
    { status: "invalid-token" },
    new Response(null, { status: 503 }),
    { status: "ok" },
    { status: "ok" },
  );
  const health = (headers: HeadersInit) => restricted(new Request("http://bridge/healthz", { headers }));
  for (const [header, value] of [
    ["X-API-Key", "bad"],
    ["Authorization", "Token unavailable"],
  ] as const) {
    const res = await health({ [header]: value });
    expect(res.status).toBe(403);
    expect(await res.text()).toBe("");
  }
  for (const [header, value] of [
    ["X-API-Key", "pdns"],
    ["Authorization", "Token desec"],
  ] as const) {
    const res = await health({ [header]: value });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
  }
  expect(requests.map((r) => r.auth)).toEqual([
    "Bearer bad",
    "Bearer unavailable",
    "Bearer pdns",
    "Bearer desec",
  ]);
  expect(requests.every((r) => r.path === "/api/user/session/get")).toBe(true);
});

test("restricted mode checks the key before revealing local errors, including unknown routes", async () => {
  const { restricted, requests } = setup(
    { status: "invalid-token" },
    { status: "ok" },
    new Response(null, { status: 503 }),
    { status: "ok" },
  );
  const unknown = (key: string) =>
    restricted(new Request("http://bridge/unknown", { headers: { "X-API-Key": key } }));
  const rejected = await unknown("bad");
  expect(rejected.status).toBe(403);
  expect(await rejected.text()).toBe("");
  const verified = await unknown("valid");
  expect(verified.status).toBe(404);
  expect(await verified.json()).toEqual({ error: "Unknown endpoint" });
  const invalid = () =>
    restricted(
      new Request("http://bridge/api/v1/domains/", {
        method: "POST",
        headers: { Authorization: "Token desec" },
        body: "{",
      }),
    );
  expect((await invalid()).status).toBe(403);
  const validation = await invalid();
  expect(validation.status).toBe(400);
  expect(await validation.json()).toEqual({ detail: "Expected a JSON body" });
  expect(requests.map((r) => r.auth)).toEqual(["Bearer bad", "Bearer valid", "Bearer desec", "Bearer desec"]);
  expect(requests.every((r) => r.path === "/api/user/session/get")).toBe(true);
});

test("verified callers keep normal responses unless Technitium rejects the token mid-request", async () => {
  for (const [reply, status] of [
    [ok, 200],
    [{ status: "error", errorMessage: "Access was denied." }, 403],
    [{ status: "error", errorMessage: "No such zone" }, 404],
    [new Response(null, { status: 500 }), 502],
    [{ status: "invalid-token" }, 403],
  ] as const) {
    const { restricted, requests } = setup({ status: "ok" }, reply);
    const res = await restricted(new Request("http://bridge" + path, { headers: { "X-API-Key": "valid" } }));
    expect(res.status).toBe(status);
    if ("status" in reply && reply.status === "invalid-token") expect(await res.text()).toBe("");
    else expect(res.headers.get("content-type")).toContain("application/json");
    expect(requests.map((r) => r.path)).toEqual(["/api/user/session/get", "/api/zones/records/get"]);
  }
});

test("deSEC forwards the caller's token and returns errors without upstream details", async () => {
  const { call, desec, requests } = setup(
    { status: "invalid-token", errorMessage: "private" },
    { status: "error", errorMessage: "Access was denied." },
  );
  expect((await call("/api/v1/domains/")).status).toBe(401);
  const rejected = await desec("");
  expect(rejected.status).toBe(401);
  expect(rejected.headers.get("WWW-Authenticate")).toBe("Token");
  expect(await rejected.json()).toEqual({ detail: "Invalid API key" });
  expect((await desec(rrsets)).status).toBe(403);
  expect(requests[0]).toEqual({ path: "/api/zones/list", payload: "", auth: "Bearer deSEC-key" });
});

test("deSEC and PowerDNS serialize writes to the same zone with separate tokens", async () => {
  const { call, desec, requests } = setup(ok, { status: "ok" }, ok, { status: "ok" });
  const results = await Promise.all([
    call(path, "PATCH", { rrsets: [replace] }, "pdns"),
    desec("EXAMPLE.test./rrsets/www/A/", "DELETE"),
  ]);
  expect(results.map((r) => r.status)).toEqual([204, 204]);
  const tokens = requests.map((r) => r.auth);
  expect(tokens[0]).toBe(tokens[1]);
  expect(tokens[2]).toBe(tokens[3]);
  expect(new Set(tokens)).toEqual(new Set(["Bearer pdns", "Bearer deSEC-key"]));
});

test("deSEC omits hidden records and SOA and matches nested names and filters", async () => {
  const records = [
    { ...address, name: "sub.www.example.test" },
    { ...address, disabled: true },
    {
      ...address,
      name: zone.name,
      type: "SOA",
      rData: {
        primaryNameServer: "ns.test",
        responsiblePerson: "user@test",
        serial: 1,
        refresh: 1,
        retry: 1,
        expire: 1,
        minimum: 1,
      },
    },
  ];
  const data = { status: "ok", response: { zone, records } };
  const { desec } = setup(data, data, data);
  const result = await desec(rrsets);
  expect(await result.json()).toMatchObject([
    {
      domain: zone.name,
      subname: "sub.www",
      name: "sub.www.example.test.",
      type: "A",
      ttl: 300,
      records: ["192.0.2.1"],
    },
  ]);
  expect(await (await desec(rrsets + "?subname=&type=A")).json()).toEqual([]);
  expect((await desec(rrsets + "sub.www.../A/")).status).toBe(200);
});

test("deSEC rejects mismatched names, conflicting creates and invalid batches before writes", async () => {
  const item = { subname: "www", type: "A", ttl: 120, records: ["192.0.2.5"] };
  const { desec, requests } = setup(ok, ok, ok, ok);
  expect((await desec(rrsets + "www/A/", "PATCH", { ...item, subname: "other" })).status).toBe(400);
  expect((await desec(rrsets, "POST", item)).status).toBe(400);
  expect(
    (
      await desec(rrsets, "PATCH", [
        { ...item, records: [] },
        { ...item, subname: "other", records: ["invalid"] },
      ])
    ).status,
  ).toBe(400);
  expect((await desec(rrsets, "PUT", [item, item])).status).toBe(400);
  expect(requests.every((r) => r.path === "/api/zones/records/get")).toBe(true);
});

test("deSEC guards parent and secondary zones and leaves disabled-only sets untouched", async () => {
  const { desec, requests } = setup(
    ok,
    { status: "ok", response: { zone: { ...zone, type: "Secondary" }, records: [address] } },
    { status: "ok", response: { zone, records: [{ ...address, disabled: true }] } },
  );
  expect((await desec("child.example.test/", "DELETE")).status).toBe(204);
  expect((await desec(rrsets + "www/A/", "DELETE")).status).toBe(403);
  expect((await desec(rrsets + "www/A/", "DELETE")).status).toBe(204);
  expect(requests).toHaveLength(3);
  expect(requests.every((r) => r.path === "/api/zones/records/get")).toBe(true);
});

test("health and missing keys need no upstream calls", async () => {
  const { call, requests } = setup();
  expect((await call("/healthz", "GET", undefined, "")).status).toBe(200);
  expect((await call(path, "DELETE", undefined, "")).status).toBe(401);
  expect((await call("/api/v1/servers/other/zones")).status).toBe(404);
  expect(requests).toHaveLength(0);
});

test("discovery checks the caller with Technitium and omits session data", async () => {
  const { call, requests } = setup({ status: "ok", token: "private" }, { status: "invalid-token" });
  const res = await call("/api/v1/servers");
  const data = await res.text();
  expect(JSON.parse(data)).toMatchObject([{ id: "localhost" }]);
  expect(data).not.toContain("private");
  expect(requests[0]).toEqual({ path: "/api/user/session/get", payload: "", auth: "Bearer key" });
  expect((await call("/api", "GET", undefined, "revoked")).status).toBe(401);
});

test("queued updates use each caller's token throughout the read and write", async () => {
  const { call, requests } = setup(ok, { status: "ok" }, ok, { status: "ok" });
  const results = await Promise.all(
    ["first", "second"].map((key) => call(path, "PATCH", { rrsets: [replace] }, key)),
  );
  expect(results.map((r) => r.status)).toEqual([204, 204]);
  expect(requests.map((r) => r.auth)).toEqual([
    "Bearer first",
    "Bearer first",
    "Bearer second",
    "Bearer second",
  ]);
});

test("Technitium decides authentication and permissions", async () => {
  for (const [reply, status] of [
    [{ status: "invalid-token", errorMessage: "private" }, 401],
    [{ status: "error", errorMessage: "Access was denied." }, 403],
    [new Response("private", { status: 401 }), 401],
    [new Response("private", { status: 403 }), 403],
  ] as const) {
    const { call, requests } = setup(reply);
    const result = await call(path, "DELETE", undefined, "private");
    expect(result.status).toBe(status);
    expect(await result.text()).not.toContain("private");
    expect(requests).toEqual([
      {
        path: "/api/zones/records/get",
        payload: "zone=example.test&domain=example.test&listZone=true",
        auth: "Bearer private",
      },
    ]);
  }
});

test("list filters by exact name and hides internal and forwarder zones", async () => {
  const { call, requests } = setup({
    status: "ok",
    response: {
      zones: [
        zone,
        { ...zone, internal: true },
        { ...zone, type: "Forwarder" },
        { ...zone, name: "other.test" },
      ],
    },
  });
  const response = await call(root + "?zone=EXAMPLE.TEST.&dnssec=false");
  const data = await response.json();
  expect(data).toHaveLength(1);
  expect(data).toMatchObject([{ name: "example.test.", kind: "Native", serial: 7 }]);
  expect(data).not.toMatchObject([{ dnssec: false }]);
  expect(requests[0]).toEqual({ path: "/api/zones/list", payload: "", auth: "Bearer key" });
});

test("exact zone guard and read-only zones block writes", async () => {
  for (const [target, status] of [
    [{ ...zone, name: "test" }, 404],
    [{ ...zone, internal: true }, 404],
    [{ ...zone, type: "Secondary" }, 403],
  ] as const) {
    const { call, requests } = setup({ status: "ok", response: { zone: target, records: [] } });
    expect((await call(path, "DELETE")).status).toBe(status);
    expect(requests).toHaveLength(1);
  }
});

test("errors are JSON and never forward upstream debug data", async () => {
  for (const reply of [
    { status: "ok", response: { records: [] } },
    { status: "error", stackTrace: "private" },
  ]) {
    const { call } = setup(reply);
    const response = await call(path);
    expect(response.status).toBe(502);
    expect(await response.text()).not.toContain("private");
  }
});

test("a malformed change cannot cause earlier deletes to run", async () => {
  for (const bad of [
    { ...replace, name: "badexample.test" },
    { ...replace, name: "other.example.test", records: [{ content: "192.0.2.1\nx 1 IN A 192.0.2.2" }] },
    { ...replace, type: "SOA" },
    { ...replace, ttl: -1 },
    { ...replace, name: "example.test", type: "CNAME", records: [{ content: "alias.test." }] },
    { ...replace, name: "other.example.test", records: undefined },
  ]) {
    const { call, requests } = setup(ok);
    const result = await call(path, "PATCH", { rrsets: [remove, bad] });
    expect(result.status).toBe(422);
    expect(requests.every((r) => r.path === "/api/zones/records/get")).toBe(true);
  }
});

test("replacing records only imports named RRsets and scopes all writes", async () => {
  const { call, requests } = setup(ok);
  expect((await call(path, "PATCH", { rrsets: [replace] })).status).toBe(204);
  expect(requests[1]?.path).toBe(
    "/api/zones/import?zone=example.test&overwrite=true&overwriteZone=false&overwriteSoaSerial=false",
  );
  expect(requests[1]?.payload).toBe("www.example.test. 60 IN A 192.0.2.2\n");
});

test("failure after deleting a record signals partial success", async () => {
  const { call, requests } = setup(ok, { status: "ok" }, { status: "error" });
  const result = await call(path, "PATCH", { rrsets: [remove, { ...replace, name: "new.example.test" }] });
  expect(result.status).toBe(502);
  expect(await result.text()).toContain("Partial update");
  expect(requests[1]?.payload).toContain(
    "zone=example.test&domain=www.example.test&type=A&ipAddress=192.0.2.1",
  );
});

test("failed initial import cleans up only a newly created zone", async () => {
  const input = { name: "example.test.", rrsets: [replace] };
  const { call, requests } = setup({ status: "ok" }, { status: "error" });
  expect((await call(root, "POST", input)).status).toBe(422);
  expect(requests.map((r) => r.path.split("?")[0])).toEqual([
    "/api/zones/create",
    "/api/zones/import",
    "/api/zones/delete",
  ]);
  const conflict = setup({ status: "error", errorMessage: "Zone already exists" });
  expect((await conflict.call(root, "POST", input)).status).toBe(409);
  expect(conflict.requests).toHaveLength(1);
});

test("DNS normalization preserves wildcard owners, binary TXT and SOA mailbox escapes", () => {
  expect(nameOf("*.ExAmPlE.test.", true)).toBe("*.example.test");
  expect(encode("AAAA", "2001:0db8::1").content).toBe("2001:db8::1");
  expect(encode("TXT", String.raw`"a\000" "\255"`).wire).toBe("\\# 5 02610001ff");
  expect(() => encode("TXT", '"bad" trailing')).toThrow();
  expect(() => encode("TXT", '""')).toThrow();
  expect(() => encode("TXT", '"' + "a".repeat(256) + '"')).toThrow();
  const sets = group([
    {
      ...address,
      type: "SOA",
      rData: {
        primaryNameServer: "ns.test",
        responsiblePerson: "first.last@test",
        serial: 1,
        refresh: 2,
        retry: 3,
        expire: 4,
        minimum: 5,
      },
    },
  ]);
  expect([...sets.values()][0]?.records[0]?.content).toBe("ns.test. first\\.last.test. 1 2 3 4 5");
});
