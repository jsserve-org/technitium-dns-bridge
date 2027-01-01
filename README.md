# PowerDNS and deSEC API bridge for Technitium

Point PowerDNS Authoritative or deSEC API v1 clients at this Bun service to manage the same zones and records on Technitium DNS Server. Technitium stores the records, serves DNS, and manages SOA serials. The bridge has no database and listens on HTTP port 8081 by default.

[Explore the interactive API examples](https://powerapi-bridge.agents.ai.yhw.tw/) or [browse the Astro website source](website/).

## Run with Docker Compose

Download [compose.yaml](compose.yaml) or run these commands from the repository. The bridge connects to an existing Technitium server and publishes both APIs on `127.0.0.1:8081`.

```sh
docker compose up -d
docker compose logs bridge
```

By default Compose uses `http://host.docker.internal:5380`. This HTTP connection carries tokens in plaintext. Limit console access to the trusted Docker network or configure an HTTPS endpoint. Inside the container, `127.0.0.1` points to the bridge itself. If you already copied `.env.example`, change its URL before starting Compose.

To require authentication on every route including `/healthz`, save these settings in `.env` next to `compose.yaml` before starting the service.

```dotenv
TECHNITIUM_URL=http://host.docker.internal:5380
ERROR_MODE=restricted
```

If both services share a Docker network, use the Technitium service name, for example `http://dns:5380`. Compose uses `BRIDGE_HOST` and `BRIDGE_PORT` for the host binding and keeps the container port at 8081. Clients supply their tokens per request.

Compose tracks `latest` by default. To pin a release or roll back, set `BRIDGE_IMAGE=ghcr.io/jsserve-org/technitium-dns-bridge:sha-<full-commit-sha>` in `.env` with the desired commit. Run `docker compose pull && docker compose up -d` to apply the change.

### Self-signed Technitium HTTPS

The bridge verifies the Technitium certificate by default. If you use a self-signed certificate on a trusted, isolated network, you can opt out in `.env` and recreate the bridge with `docker compose up -d`.

```dotenv
TECHNITIUM_URL=https://host.docker.internal:53443
TECHNITIUM_ALLOW_UNTRUSTED_TLS=true
```

Use the actual HTTPS address and port of your console. If you maintain your own Compose file, add `TECHNITIUM_ALLOW_UNTRUSTED_TLS: "${TECHNITIUM_ALLOW_UNTRUSTED_TLS-false}"` under the bridge's `environment` section.

**This disables certificate and hostname verification for all HTTPS requests to Technitium.** An impersonated server could receive callers' tokens. Prefer a trusted certificate whenever possible. The option has no effect on HTTP, connectivity timeouts, or the client-facing TLS configuration. Remove the setting or use `false` to restore verification.

## Run with Bun

1. Run `bun install --frozen-lockfile` and `cp .env.example .env`.
2. Set `TECHNITIUM_URL` to the web console base URL without `/api`. Bun loads the local `.env` automatically.
3. Run `bun start`.

Use `http://127.0.0.1:8081` for clients that append `/api/v1` themselves. For clients that expect a versioned endpoint, use `http://127.0.0.1:8081/api/v1/`. Both APIs run on the same port.

Give each client **its own Technitium API token**. The bridge forwards it as a bearer token on every upstream call for that request. Technitium manages tokens and permissions. The bridge has no key store or shared credentials.

| Client | Request header | Collection path |
| --- | --- | --- |
| PowerDNS (server ID `localhost`) | `X-API-Key: <token>` | `/api/v1/servers/localhost/zones` |
| deSEC | `Authorization: Token <token>` | `/api/v1/domains/` |

The service binds to `127.0.0.1` unless you set `HOST`. Override the port with `PORT`. Keep both connections private and use HTTPS across untrusted networks.

## Error responses

Set `ERROR_MODE` in `.env` and restart the bridge or recreate the container. Both APIs use the same setting.

| Setting | Missing or rejected credentials | Valid Technitium token |
| --- | --- | --- |
| `ERROR_MODE=normal` (default) | JSON 401 on authentication failure | Normal status codes and JSON errors |
| `ERROR_MODE=restricted` | Empty 403, including on unknown routes | Same responses as normal mode, including JSON 404 for missing resources |

PowerDNS errors use `{"error":"…"}` and deSEC errors use `{"detail":"…"}`. In normal mode local routing and validation can return an error before Technitium checks a supplied token. Restricted mode checks the token with Technitium before routing, adding a session lookup to DNS operations. If verification is unavailable, the bridge returns an empty 403. After verification, permission denials still return JSON 403.

In restricted mode the bridge aims to return an empty 403 two seconds after receiving the request, whether credentials are missing, rejected, or impossible to verify. The session lookup times out after 1.9 seconds. A slower check can therefore reject a valid token. Successful checks proceed immediately. DNS operations and normal-mode requests keep their 15-second upstream timeout. Network latency, server load, and a token rejected during a later DNS operation can still affect response times.

`GET /healthz` is public in normal mode and checks only the bridge process. In restricted mode, use a dedicated Technitium monitoring user with no Zones permissions. Configure the monitor to send its token via `X-API-Key: <token>` or `Authorization: Token <token>`. A verified token gets HTTP 200 with `{"status":"ok"}`. Missing or rejected credentials and verification outages return an empty 403.

The setting covers bridge responses. Bun can reject requests before the handler runs, including bodies over the 2 MiB limit (HTTP 413).

### Troubleshoot an empty 403

Check the connection from inside the running container without sending a token. This uses the configured console URL and the same session endpoint as the bridge.

```sh
docker compose exec -T bridge bun -e '
const url = process.env.TECHNITIUM_URL.replace(/\/+$/, "") + "/api/user/session/get";
console.log(new URL(url).origin);
try {
  const r = await fetch(url, {
    method: "POST", body: new URLSearchParams(), redirect: "manual",
    tls: { rejectUnauthorized: process.env.TECHNITIUM_ALLOW_UNTRUSTED_TLS?.trim().toLowerCase() !== "true" },
    signal: AbortSignal.timeout(5000),
  });
  console.log(r.status, (await r.json().catch(() => null))?.status ?? "no JSON status");
} catch (e) { console.log(e.code ?? e.name); }
'
```

On Technitium 15.6.2, `200 invalid-token` confirms the endpoint answered the anonymous request. For a timeout, check the container's route to the console and the firewall. For a redirect, configure the final console URL directly. For a TLS error, check the certificate hostname and the container's trust store.

## Run with Docker

Use the same `.env` with a `TECHNITIUM_URL` reachable from the container. For example, use `http://dns:5380` on a shared Docker network where your DNS service is named `dns`. Leave `HOST` unset so the container can accept connections on its published port.

The [GHCR image](https://github.com/jsserve-org/technitium-dns-bridge/pkgs/container/technitium-dns-bridge) supports Linux on AMD64 and ARM64. After the tests pass on `main`, GitHub Actions publishes the commit tag, smoke-tests it with Compose, then promotes it to `latest`.

```sh
image=ghcr.io/jsserve-org/technitium-dns-bridge:latest
docker pull "$image"
docker run --rm --env-file .env -p 127.0.0.1:8081:8081 "$image"
```

To build from a local checkout, replace the pull command with `docker build -t "$image" .`.

If using a shared network, add `--network <network-name>` to the run options. On Docker Desktop, a Technitium instance running on the host can be reached at `http://host.docker.internal:5380` if the console accepts connections from Docker.

## deSEC example

Set `TOKEN` in your client shell to your Technitium API token. Point the client's API URL at the bridge before supplying the token. The following commands find the closest matching zone, create or replace a TXT record in an existing `example.test` zone, then read it back. A replacement sets **all active values** for that name and type.

```sh
domains=http://127.0.0.1:8081/api/v1/domains
curl -fsS -H "Authorization: Token $TOKEN" "$domains/?owns_qname=_acme-challenge.example.test"
curl -fsS -X PATCH -H "Authorization: Token $TOKEN" -H 'Content-Type: application/json' \
  "$domains/example.test/rrsets/" --data-binary @- <<'JSON'
[
  {"subname": "_acme-challenge", "type": "TXT", "ttl": 60, "records": ["\"proof\""]}
]
JSON
curl -fsS -H "Authorization: Token $TOKEN" "$domains/example.test/rrsets/_acme-challenge/TXT/"
```

## PowerDNS example

Set `TOKEN` in your client shell to your Technitium API token. The following commands list zones and replace the A records of `www.example.test.` in an existing `example.test.` zone. A successful PATCH returns HTTP 204 with an empty body.

```sh
zones=http://127.0.0.1:8081/api/v1/servers/localhost/zones
curl -fsS -H "X-API-Key: $TOKEN" "$zones"
curl -fsS -X PATCH -H "X-API-Key: $TOKEN" -H 'Content-Type: application/json' \
  "$zones/example.test." --data-binary @- <<'JSON'
{
  "rrsets": [{
    "name": "www.example.test.",
    "type": "A",
    "changetype": "REPLACE",
    "ttl": 300,
    "records": [{"content": "192.0.2.10", "disabled": false}]
  }]
}
JSON
curl -fsS -H "X-API-Key: $TOKEN" \
  "$zones/example.test.?rrset_name=www.example.test.&rrset_type=A"
```

## Technitium permissions

Tested against Technitium DNS Server 15.6.2 using bearer authentication. The bridge uses the [Technitium API](https://github.com/TechnitiumSoftware/DnsServer/blob/master/APIDOCS.md) to implement a subset of the [PowerDNS zone API](https://doc.powerdns.com/authoritative/http-api/zone.html).

| Operation | Zones section | Individual zone |
| --- | --- | --- |
| List zones | View | View |
| Read one zone | — | View |
| Import new or replacement RRsets | Modify | View, Modify |
| Delete a whole RRset | — | View, Delete |
| Create a zone | Modify | The creator needs View and Modify for initial records |
| Delete a zone | Delete | View, Delete |

For ordinary record management grant section View and Modify, plus View, Modify and Delete on the intended zones. Leave section Delete off to prevent zone deletion. Section Modify also allows creating zones. If initial records fail after zone creation, the bridge attempts cleanup, which needs zone deletion rights.

## deSEC compatibility

The bridge supports the DNS subset of the deSEC [domain](https://desec.readthedocs.io/en/latest/dns/domains.html) and [RRset](https://desec.readthedocs.io/en/latest/dns/rrsets.html) APIs.

| Path under `/api/v1/domains/` | Operations |
| --- | --- |
| Collection root | GET lists visible zones, optionally filtered by `owns_qname`. POST with `{"name":"example.test"}` creates a Primary. |
| `{domain}/` | GET reads a zone. DELETE removes the entire zone, including hidden records. |
| `{domain}/rrsets/` | GET lists active RRsets with optional `type` and `subname` filters. POST creates one object or an array. PUT and PATCH take arrays and can create or update sets. |
| `{domain}/rrsets/{subname}/{type}/` | GET reads an RRset. PUT replaces it. PATCH changes its TTL or values. DELETE removes its active records. |

Use relative names like `www` or `_service._tcp`. For the apex use `@` or `...` in the path and `"subname": ""` in JSON. Use uppercase types. For bulk PATCH, supply a TTL when creating a set. An empty `records` array in PATCH or PUT removes its active values. SOA is hidden. Disabled records are excluded and retained during RRset edits. Comments stay with matching records.

**Bulk writes are not atomic.** Validation runs before writes, but a failed upstream call can leave earlier changes in place. Both APIs share the same per-zone write queue. Lists return all results without pagination. Missing timestamps are null, `minimum_ttl` is 0 and `keys` is empty. The bridge omits deSEC account management, token management, delegation checks, DNSSEC, and zone file import/export.

## PowerDNS compatibility and shared limits

- API discovery is available at `/api`, `/api/v1/servers`, and `/api/v1/servers/localhost`.
- `GET` and `POST` on `/api/v1/servers/localhost/zones` list and create zones. Append a zone name, such as `/example.test.`, for `GET`, `PATCH`, or `DELETE`. List filters include `zone` and `dnssec`. Detail filters include `rrsets`, `rrset_name`, `rrset_type`, `record_count`, and `include_disabled`.
- Primary zones appear as `Native`. Creating `Native` or `Master` creates a Technitium Primary with optional `nameservers` and initial `rrsets`. Secondary zones appear as read-only `Slave` zones. Internal, root, forwarder, and other zone types are excluded.
- Read and write A, AAAA, CAA, CNAME, DNAME, MX, NS, PTR, SRV, and TXT. SOA is read-only. Other types are omitted from responses and rejected on write. Replacing a supported set leaves other types alone. Deleting a zone removes **all** its data.
- Use one change per name and type in a PATCH. `REPLACE` sets the entire RRset. `DELETE` removes it. `EXTEND` and `PRUNE` take one record each. An empty `REPLACE` deletes the set. Use absolute ASCII or punycode names. The bridge accepts one comment per set and stores it on the first record. It supports disabled records.
- TXT uses DNS-style quoted strings, each 1–255 bytes. For example, JSON `{"content":"\"first\" \"second\""}` represents two strings in one record. CAA values must be nonempty printable ASCII. Technitium's individual delete endpoint cannot address empty string values reliably.
- The bridge validates batches before writing and serializes writes per zone within one process. Deletes run individually before a partial zone import. **Updates are not transactional.** After a failed write or dropped connection, read the zone again before retrying. Other writers and additional bridge instances can race. Technitium may remove matching PTRs when deleting A or AAAA records if the token can delete reverse records. Replacing a set can reset Technitium-specific metadata such as expiration or glue.
- DNSSEC management, transfers, notification, search, statistics, zone settings, and PowerDNS administrative endpoints are outside this subset.

## Tests

The HTTPS test uses the OpenSSL CLI to create a disposable self-signed certificate.

```sh
bun run typecheck
bun test
bun run test:integration
```

The integration test starts a disposable `technitium/dns-server:latest` Docker container on random loopback ports, obtains a test token from that instance, exercises the HTTP bridge, checks live DNS answers, and removes the container. It ignores the configured DNS URL. Set `TEST_DNS_IMAGE` to test another image.
