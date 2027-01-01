import { z } from "zod";
import { apply, plan } from "./changes";
import { body, decodeSegment, empty, type Exclusive } from "./http";
import { check, group, nameOf, newZoneName, writable, type RRSet } from "./records";
import { ApiError, type Technitium, type ResourceRecord, type Zone } from "./technitium";

const input = z.object({
  subname: z.string().optional(),
  type: z.string().optional(),
  ttl: z.int().min(0).max(2147483647).optional(),
  records: z.array(z.string()).max(4091).optional(),
});
type Input = z.infer<typeof input>;
type Target = { subname: string; type: string };

function domain(zone: Zone, detail = false) {
  return {
    name: zone.name.toLowerCase(),
    minimum_ttl: 0,
    created: null,
    published: null,
    touched: zone.lastModified ?? null,
    ...(detail && { keys: [] }),
  };
}

function owner(zone: string, subname: string) {
  return (subname ? nameOf(subname + "." + zone, true) : zone) + ".";
}

function visibleSets(zone: string, records: ResourceRecord[]) {
  const times = new Map<string, string>();
  for (const record of records) {
    const key = record.name.toLowerCase() + "." + record.type;
    if (!record.disabled && record.lastModified && record.lastModified > (times.get(key) ?? "")) {
      times.set(key, record.lastModified);
    }
  }
  return [...group(records, false).values()]
    .filter((set) => writable.has(set.type))
    .map((set) => ({
      domain: zone,
      subname: set.name === zone + "." ? "" : set.name.slice(0, -zone.length - 2),
      name: set.name,
      type: set.type,
      ttl: set.ttl,
      records: set.records.map((r) => r.content),
      created: null,
      touched: times.get(set.name + set.type) ?? null,
    }));
}

function readSets(
  zone: string,
  records: ResourceRecord[],
  target: Target | undefined,
  params: URLSearchParams,
) {
  const type = target?.type ?? params.get("type");
  const subname = target?.subname ?? params.get("subname");
  if (type === "SOA") throw new ApiError(403, "SOA is managed by Technitium");
  const matches = visibleSets(zone, records).filter(
    (set) =>
      (type === null || type === set.type) && (subname === null || subname.toLowerCase() === set.subname),
  );
  if (!target) return Response.json(matches);
  if (!matches.length) throw new ApiError(404, "RRset not found");
  return Response.json(matches[0]);
}

function changeFor(
  zone: string,
  method: string,
  item: Input,
  target: Target | undefined,
  sets: Map<string, RRSet>,
) {
  const type = item.type ?? target?.type;
  const subname = item.subname ?? target?.subname ?? (method === "POST" ? "" : undefined);
  check(type && writable.has(type), "Expected a supported uppercase record type");
  check(subname !== undefined, "Missing subname");
  const name = owner(zone, subname);
  if (target) {
    check(type === target.type && name === owner(zone, target.subname), "RRset does not match the URL");
  }

  const old = sets.get(name + type);
  const enabled = old?.records.filter((r) => !r.disabled) ?? [];
  if (method === "POST") check(!enabled.length, "RRset already exists");
  if (target && !enabled.length && method !== "DELETE") throw new ApiError(404, "RRset not found");

  const partial = method === "PATCH" || method === "DELETE";
  const records =
    item.records?.map((content) => ({ content, disabled: false })) ??
    (partial && enabled.length ? enabled : undefined);
  check(records, "Missing records");
  check(method !== "POST" || records.length, "Cannot create an empty RRset");
  const ttl = item.ttl ?? (partial ? old?.ttl : undefined);
  check(!records.length || ttl !== undefined, "Missing ttl");

  // deSEC only exposes active records. Never erase hidden records on replacement.
  const disabled = old?.records.filter((r) => r.disabled) ?? [];
  return {
    name,
    type,
    changetype: "REPLACE" as const,
    ttl: records.length ? ttl : old?.ttl,
    records: [...records, ...disabled],
  };
}

async function writeSets(
  client: Technitium,
  zone: string,
  records: ResourceRecord[],
  method: string,
  target: Target | undefined,
  payload: Input | Input[],
) {
  const sets = group(records);
  const items = Array.isArray(payload) ? payload : [payload];
  const changes = items
    .map((item) => changeFor(zone, method, item, target, sets))
    .filter((change) => {
      // An idempotent delete must not rewrite an RRset containing only hidden records.
      const current = sets.get(change.name + change.type);
      return change.records.some((r) => !r.disabled) || current?.records.some((r) => !r.disabled);
    });
  const updated = new Set(
    changes.filter((c) => c.records.some((r) => !r.disabled)).map((c) => c.name + c.type),
  );
  if (changes.length) await apply(client, zone, plan(zone, changes, records));
  const status = method === "POST" ? 201 : 200;
  if (!updated.size) return Array.isArray(payload) ? Response.json([], { status }) : empty();

  const result = await client.get(zone).catch(() => {
    throw new ApiError(502, "Records written but the updated zone could not be read");
  });
  const saved = visibleSets(zone, result.records).filter((set) => updated.has(set.name + set.type));
  if (saved.length !== updated.size) throw new ApiError(502, "Could not confirm the updated RRsets");
  return Response.json(Array.isArray(payload) ? saved : saved[0], { status });
}

export async function desec(
  request: Request,
  path: string,
  params: URLSearchParams,
  client: Technitium,
  exclusive: Exclusive,
) {
  const method = request.method;
  const invalidMethod = new ApiError(405, "Method not allowed");
  if (path === "/api/v1/domains") {
    if (method === "GET") {
      const zones = (await client.list()).map((z) => domain(z));
      const query = params.get("owns_qname");
      if (query === null) return Response.json(zones);
      const qname = nameOf(query, true);
      const matches = zones.filter((z) => qname === z.name || qname.endsWith("." + z.name));
      return Response.json(matches.sort((a, b) => b.name.length - a.name.length).slice(0, 1));
    }
    if (method !== "POST") throw invalidMethod;
    const data = await body(request, z.object({ name: z.string(), zonefile: z.never().optional() }));
    const zone = newZoneName(data.name);
    return exclusive(zone, async () => {
      await client.create(zone);
      const created = await client.get(zone).catch(() => {
        throw new ApiError(502, "Domain created but the new zone could not be read");
      });
      return Response.json(domain(created.zone, true), { status: 201 });
    });
  }

  const match = /^\/api\/v1\/domains\/([^/]+)(\/rrsets(?:\/([^/]+)\/([^/]+))?)?$/.exec(path);
  if (!match) throw new ApiError(404, "Unknown endpoint");
  const zone = nameOf(decodeSegment(match[1]!));
  const isSets = Boolean(match[2]);
  let target: Target | undefined;
  if (match[3] && match[4]) {
    const subname = decodeSegment(match[3]);
    target = {
      subname: subname === "@" ? "" : subname.replace(/\.\.\.$/, ""),
      type: decodeSegment(match[4]),
    };
    owner(zone, target.subname);
  }
  if (method === "GET") {
    const data = await client.get(zone);
    return isSets ? readSets(zone, data.records, target, params) : Response.json(domain(data.zone, true));
  }
  let payload: Input | Input[];
  if (!isSets || method === "DELETE") {
    if (method !== "DELETE" || (isSets && !target)) throw invalidMethod;
    payload = { records: [] };
  } else if (method === "POST" && !target) {
    payload = await body(request, z.union([input, z.array(input)]));
  } else if (method === "PATCH" || method === "PUT") {
    payload = target ? await body(request, input) : await body(request, z.array(input));
  } else throw invalidMethod;

  return exclusive(zone, async () => {
    const data = await client.get(zone).catch((error) => {
      if (method === "DELETE" && error instanceof ApiError && error.status === 404) return null;
      throw error;
    });
    if (!data) return empty();
    if (data.zone.type !== "Primary") throw new ApiError(403, "Secondary zones are read-only");
    if (isSets) return writeSets(client, zone, data.records, method, target, payload);
    await client.delete(zone);
    return empty();
  });
}
