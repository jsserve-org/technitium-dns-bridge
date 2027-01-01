import { $ } from "bun";
import assert from "node:assert/strict";
import { Resolver } from "node:dns/promises";
import { bridge } from "../src/app";
import type { RRSet } from "../src/records";

// Always create an isolated server. Never run destructive tests against .env.
const password = crypto.randomUUID();
const image = process.env.TEST_DNS_IMAGE ?? "technitium/dns-server:latest";
const id = (
  await $`docker run --rm -d -p 127.0.0.1::5380 -p 127.0.0.1::53/udp -e DNS_SERVER_DOMAIN=ns1.test -e DNS_SERVER_ADMIN_PASSWORD=${password} ${image}`.text()
).trim();

async function login(base: string) {
  for (let attempt = 0; attempt < 60; attempt++) {
    const response = await fetch(base + "/api/user/login", {
      method: "POST",
      body: new URLSearchParams({ user: "admin", pass: password, includeInfo: "true" }),
      signal: AbortSignal.timeout(2000),
    }).catch(() => undefined);
    if (response?.ok) {
      const data = (await response.json()) as { token: string; info: { version: string } };
      assert.ok(data.token, "Could not log in to test server");
      console.log("Testing Technitium", data.info.version);
      return data.token;
    }
    await Bun.sleep(500);
  }
  throw new Error("Technitium did not start");
}

try {
  const base = "http://" + (await $`docker port ${id} 5380/tcp`.text()).trim();
  const session = await login(base);
  const tokenResponse = await fetch(base + "/api/user/createToken", {
    method: "POST",
    headers: { Authorization: "Bearer " + session },
    body: new URLSearchParams({ tokenName: "bridge-test" }),
  });
  const { token } = (await tokenResponse.json()) as { token: string };
  assert.ok(token, "Test server did not issue a token");
  const resolver = new Resolver({ timeout: 2000, tries: 2 });
  resolver.setServers([(await $`docker port ${id} 53/udp`.text()).trim()]);
  for (const mode of ["normal", "restricted"] as const) {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: bridge(base, mode) });
    try {
      await checkErrors(server.url, token, mode);
      await exercise(server.url, token, resolver);
      await exerciseDesec(server.url, token, resolver);
      console.log("Integration checks passed in", mode, "mode");
    } finally {
      server.stop(true);
    }
  }
} finally {
  await $`docker rm -f ${id}`.quiet();
}

async function checkErrors(base: URL, token: string, mode: "normal" | "restricted") {
  const health = new URL("/healthz", base);
  const anonymous = await fetch(health);
  assert.equal(anonymous.status, mode === "restricted" ? 403 : 200);
  if (mode === "restricted") assert.equal(await anonymous.text(), "");
  for (const [endpoint, header, prefix, field] of [
    ["/api/v1/servers/localhost/zones", "X-API-Key", "", "error"],
    ["/api/v1/domains", "Authorization", "Token ", "detail"],
  ] as const) {
    const verifiedHealth = await fetch(health, { headers: { [header]: prefix + token } });
    assert.equal(verifiedHealth.status, 200);
    assert.deepEqual(await verifiedHealth.json(), { status: "ok" });
    const invalidHealth = await fetch(health, { headers: { [header]: prefix + crypto.randomUUID() } });
    assert.equal(invalidHealth.status, mode === "restricted" ? 403 : 200);
    if (mode === "restricted") assert.equal(await invalidHealth.text(), "");
    for (const suffix of ["/", "/missing.test/unknown/"]) {
      const url = new URL(endpoint + suffix, base);
      for (const headers of [{}, { [header]: prefix + crypto.randomUUID() }]) {
        const res = await fetch(url, { headers });
        if (mode === "restricted") {
          assert.equal(res.status, 403);
          assert.equal(await res.text(), "");
        } else {
          assert.equal(res.status, suffix !== "/" && header in headers ? 404 : 401);
          assert.ok(field in ((await res.json()) as Record<string, unknown>));
        }
      }
      const verified = await fetch(url, { headers: { [header]: prefix + token } });
      assert.equal(verified.status, suffix === "/" ? 200 : 404);
      const data = await verified.text();
      assert.ok(!data.includes(token));
      if (suffix !== "/") assert.ok(field in JSON.parse(data));
    }
  }
}

async function exercise(base: URL, key: string, resolver: Resolver) {
  const zones = new URL("/api/v1/servers/localhost/zones", base);
  const zone = "example.test.";
  const path = "/" + zone;
  async function request(method: string, suffix: string, status: number, body?: unknown) {
    const response = await fetch(zones.href + suffix, {
      method,
      headers: { "X-API-Key": key, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    assert.equal(response.status, status, `${method} ${suffix} returned ${response.status} ${text}`);
    if (status === 204) assert.equal(text, "");
    return text;
  }
  const get = async (query = ""): Promise<{ rrsets: RRSet[]; record_count?: number }> =>
    JSON.parse(await request("GET", path + query, 200));
  const patch = (rrsets: unknown[], status = 204) => request("PATCH", path, status, { rrsets });
  const rr = (name: string, type: string, ...values: string[]) => ({
    name: name + "." + zone,
    type,
    ttl: 60,
    changetype: "REPLACE",
    records: values.map((content) => ({ content, disabled: false })),
  });
  const discovery = await fetch(new URL("/api/v1/servers", base), { headers: { "X-API-Key": key } });
  assert.equal(discovery.status, 200);
  assert.ok(!(await discovery.text()).includes(key));
  assert.equal(await request("GET", "", 200), "[]");
  const ns = ["ns1.test.", "ns2.test."];
  await request("POST", "", 201, {
    name: zone,
    kind: "Native",
    nameservers: ns,
    rrsets: [rr("keep", "A", "192.0.2.42")],
  });
  await request("POST", "", 409, { name: zone });
  await request("GET", "/missing." + zone, 404);
  assert.deepEqual(
    (await get()).rrsets
      .find((s) => s.type === "NS")
      ?.records.map((r) => r.content)
      .sort(),
    ns,
  );
  assert.equal(JSON.parse(await request("GET", "?zone=EXAMPLE.TEST", 200)).length, 1);
  const txt = rr("_acme-challenge", "TXT", '"first"', String.raw`"a\"b\\c" "x; y\010"`);
  txt.records[1]!.disabled = true;
  const sets = [
    rr("www", "A", "192.0.2.1", "192.0.2.2"),
    rr("www", "AAAA", "2001:db8::1"),
    rr("mail", "MX", "10 mx.test."),
    rr("alias", "CNAME", "www.example.test."),
    rr("_service._tcp", "SRV", "10 20 443 www.example.test."),
    rr("ca", "CAA", '0 issue "ca.test; flag=1"'),
    rr("ptr", "PTR", "ptr.test."),
    rr("delegation", "NS", "ns3.test."),
    rr("redir", "DNAME", "elsewhere.test."),
    { ...txt, comments: [{ content: "ACME" }] },
  ];
  await patch(sets);
  assert.deepEqual((await resolver.resolve4("www.example.test.")).sort(), ["192.0.2.1", "192.0.2.2"]);
  assert.deepEqual(await resolver.resolveTxt(txt.name), [["first"]]);
  const result = await get();
  for (const set of sets) {
    const actual = result.rrsets.find((s) => s.name === set.name && s.type === set.type);
    assert.equal(actual?.ttl, 60, set.type);
    assert.deepEqual(actual?.records, set.records, set.type);
  }
  const query = "?rrset_name=_acme-challenge.example.test.&rrset_type=TXT&record_count=true";
  const filtered = await get(query + "&include_disabled=false");
  assert.equal(filtered.record_count, 1);
  assert.equal(filtered.rrsets[0]?.comments[0]?.content, "ACME");
  await patch([rr("www", "A", "192.0.2.3"), rr("bad", "AAAA", "invalid")], 422);
  assert.equal(
    (await get()).rrsets.find((s) => s.name === "www." + zone && s.type === "A")?.records.length,
    2,
  );
  await patch([rr("www", "A", "192.0.2.3")]);
  assert.deepEqual(await resolver.resolve4("alias.example.test."), ["192.0.2.3"]);
  assert.equal(
    (await get()).rrsets.find((s) => s.name === "www." + zone && s.type === "A")?.records.length,
    1,
  );
  const extend = (value: string) => ({ ...rr("_acme-challenge", "TXT", value), changetype: "EXTEND" });
  await Promise.all([patch([extend('"third"')]), patch([extend('"fourth"')])]);
  await patch([extend('"fourth"')]);
  assert.equal((await get(query)).record_count, 4);
  await patch([{ ...extend('"first"'), changetype: "PRUNE" }]);
  assert.equal((await get(query)).record_count, 3);
  for (const { name, type } of sets) {
    await patch([{ name, type, changetype: "DELETE" }]);
  }
  assert.deepEqual((await get()).rrsets.map((s) => s.type).sort(), ["A", "NS", "SOA"]);
  await request("DELETE", path, 204);
  await request("GET", path, 404);
}

async function exerciseDesec(base: URL, key: string, resolver: Resolver) {
  const zone = "desec.test";
  const sets = zone + "/rrsets/";
  const pdns = new URL("/api/v1/servers/localhost/zones/" + zone + ".", base);
  const pdnsHeaders = { "X-API-Key": key, "Content-Type": "application/json" };
  const domains = new URL("/api/v1/domains/", base);
  async function request(method: string, suffix: string, status: number, body?: unknown) {
    const res = await fetch(new URL(suffix, domains), {
      method,
      headers: { Authorization: "Token " + key, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    assert.equal(res.status, status, `${method} ${suffix} returned ${res.status} ${text}`);
    assert.ok(!text.includes(key));
    if (status === 204) assert.equal(text, "");
    return text;
  }
  assert.equal(JSON.parse(await request("POST", "", 201, { name: zone })).name, zone);
  await request("POST", "", 400, { name: zone });
  await request("GET", zone + "/", 200);
  await request("POST", "", 201, { name: "sub." + zone });
  const owned = JSON.parse(await request("GET", "?owns_qname=_acme-challenge.sub.desec.test.", 200));
  assert.deepEqual(
    owned.map((z: { name: string }) => z.name),
    ["sub.desec.test"],
  );
  await request("DELETE", "sub." + zone + "/", 204);
  await request("DELETE", "sub." + zone + "/", 204);
  const apex = { type: "A", ttl: 120, records: ["192.0.2.11"] };
  await request("POST", sets, 201, apex);
  await request("POST", sets, 400, apex);
  const root = JSON.parse(await request("GET", sets + "@/A/", 200));
  assert.equal(root.name, zone + ".");
  assert.equal(root.subname, "");
  assert.equal(JSON.parse(await request("GET", sets + "?type=A&subname=", 200)).length, 1);
  assert.equal(JSON.parse(await request("PATCH", sets + ".../A/", 200, { ttl: 300 })).ttl, 300);
  await request("PUT", sets + "@/A/", 200, { ...apex, subname: "", records: ["192.0.2.12"] });
  assert.deepEqual(await resolver.resolve4(zone + "."), ["192.0.2.12"]);
  const txt = { subname: "_acme-challenge", type: "TXT", ttl: 60, records: ['"proof"'] };
  const www = { ...apex, subname: "www" };
  const detail = sets + "_acme-challenge/TXT/";
  await request("GET", detail, 404);
  await request("POST", sets, 201, [txt, www]);
  assert.deepEqual(await resolver.resolveTxt("_acme-challenge." + zone + "."), [["proof"]]);
  await request("PATCH", sets, 400, [
    { ...txt, records: [] },
    { ...www, records: ["invalid"] },
  ]);
  await request("GET", detail, 200);
  await request("PUT", sets, 200, [
    { ...www, ttl: 60 },
    { ...www, type: "AAAA", records: ["2001:db8::12"] },
  ]);
  const changed = JSON.parse(
    await request("PATCH", sets, 200, [
      { subname: "www", type: "A", records: [] },
      { subname: txt.subname, type: "TXT", records: ['"new"'] },
    ]),
  );
  assert.equal(changed.length, 1);
  assert.equal(changed[0].ttl, 60);
  await request("GET", sets + "www/A/", 404);
  const readPowerDNS = async () => {
    const res = await fetch(pdns, { headers: pdnsHeaders });
    const data = (await res.json()) as { rrsets: RRSet[] };
    return data.rrsets.find((s) => s.type === "TXT");
  };
  assert.deepEqual((await readPowerDNS())?.records, [{ content: '"new"', disabled: false }]);
  const response = await fetch(pdns, {
    method: "PATCH",
    headers: pdnsHeaders,
    body: JSON.stringify({
      rrsets: [
        {
          changetype: "REPLACE",
          name: txt.subname + "." + zone + ".",
          type: "TXT",
          ttl: 60,
          records: [{ content: '"hidden"', disabled: true }, { content: '"new"' }],
          comments: [{ content: "keep me" }],
        },
      ],
    }),
  });
  assert.equal(response.status, 204);
  assert.deepEqual(JSON.parse(await request("GET", detail, 200)).records, ['"new"']);
  await request("PATCH", detail, 204, { records: [] });
  await request("GET", detail, 404);
  const hidden = await readPowerDNS();
  assert.deepEqual(hidden?.records, [{ content: '"hidden"', disabled: true }]);
  assert.equal(hidden?.comments[0]?.content, "keep me");
  await request("DELETE", sets + "www/AAAA/", 204);
  await request("DELETE", sets + "www/AAAA/", 204);
  await request("DELETE", zone + "/", 204);
  await request("GET", zone + "/", 404);
}
