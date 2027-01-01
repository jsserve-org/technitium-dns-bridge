import { z } from "zod";
import { check, encode, group, nameOf, readContent, writable } from "./records";
import { ApiError, type ResourceRecord, type Technitium } from "./technitium";

const change = z.object({
  name: z.string(),
  type: z.string().transform((s) => s.toUpperCase()),
  changetype: z.enum(["REPLACE", "DELETE", "EXTEND", "PRUNE"]).optional(),
  ttl: z.int().min(0).max(2147483647).optional(),
  records: z
    .array(
      z.object({
        content: z.string(),
        disabled: z.boolean().default(false),
      }),
    )
    .optional(),
  comments: z
    .array(z.object({ content: z.string().max(255) }))
    .max(1)
    .optional(),
});

export const patch = z.object({ rrsets: z.array(change).min(1) });
export const create = z.object({
  name: z.string(),
  kind: z.enum(["Native", "Master"]).default("Native"),
  nameservers: z.array(z.string()).default([]),
  rrsets: z.array(change).default([]),
  dnssec: z.literal(false).optional(),
  presigned: z.literal(false).optional(),
  masters: z.array(z.string()).max(0).optional(),
  zone: z.literal("").optional(),
  account: z.literal("").optional(),
});

type Change = z.infer<typeof change>;

export function initialChanges(input: z.infer<typeof create>) {
  const changes = [...input.rrsets];
  if (input.nameservers.length) {
    changes.push({
      name: input.name,
      type: "NS",
      ttl: 3600,
      records: input.nameservers.map((content) => ({ content, disabled: false })),
    });
  }
  return changes;
}

export function plan(zone: string, changes: Change[], existing?: ResourceRecord[]) {
  const sets = group(existing ?? []);
  const lines: string[] = [];
  const deletes: { domain: string; type: string; fields: Record<string, string> }[] = [];
  const seen = new Set<string>();
  const owners = new Map<string, Set<string>>();
  const comments = new Map<string, string>();
  for (const rr of existing ?? []) {
    if (["RRSIG", "NSEC", "NSEC3"].includes(rr.type)) continue;
    const owner = rr.name.toLowerCase();
    if (rr.comments && writable.has(rr.type)) {
      const content = readContent(rr);
      if (content !== undefined) comments.set(owner + "." + rr.type + " " + content, rr.comments);
    }
    const types = owners.get(owner) ?? new Set<string>();
    types.add(rr.type);
    owners.set(owner, types);
  }

  for (const item of changes) {
    const domain = nameOf(item.name, true);
    const { type } = item;
    const key = domain + "." + type;
    check(domain === zone || domain.endsWith("." + zone), "Record is outside the zone");
    check(writable.has(type), `Unsupported record type ${type}`);
    check(!seen.has(key), "Only one change per RRset is allowed");
    seen.add(key);
    const op = item.changetype ?? (existing ? undefined : "REPLACE");
    check(op, "Missing changetype");
    check(existing || op === "REPLACE", "Initial records must use REPLACE");
    check(op === "REPLACE" || !item.comments?.length, "Only REPLACE accepts comments");
    const old = sets.get(key);
    let records = item.records ?? [];
    let ttl = item.ttl;
    if (op === "DELETE") {
      check(!records.length, "DELETE expects no records");
    } else if (op === "REPLACE") {
      check(item.records, "REPLACE requires records");
    } else {
      check(records.length === 1, `${op} expects one record`);
      const match = encode(type, records[0]!.content).content;
      const before = old?.records ?? [];
      const found = before.find((r) => encode(type, r.content).content === match);
      if (op === "EXTEND") {
        if (found) continue;
        records = [...before, ...records];
      } else {
        if (!found) continue;
        records = before.filter((r) => r !== found);
      }
      ttl = old?.ttl ?? ttl;
    }

    if (!records.length) {
      check(existing, "Initial RRsets must contain records");
      check(domain !== zone || type !== "NS", "Cannot remove the apex NS RRset");
      for (const record of old?.records ?? []) {
        const { fields } = encode(type, record.content);
        deletes.push({ domain, type, fields });
      }
      owners.get(domain)?.delete(type);
      continue;
    }

    check(ttl !== undefined, "Missing TTL");
    check(type !== "CNAME" || domain !== zone, "Cannot create an apex CNAME");
    check(!["CNAME", "DNAME"].includes(type) || records.length === 1, `Only one ${type} is allowed`);
    if (domain === zone && type === "NS") {
      check(
        records.some((r) => !r.disabled),
        "At least one apex NS must be enabled",
      );
    }
    const types = owners.get(domain) ?? new Set<string>();
    types.add(type);
    owners.set(domain, types);
    const contents = new Set<string>();
    for (const [index, record] of records.entries()) {
      const { content, wire } = encode(type, record.content);
      check(!contents.has(content), "Duplicate record");
      contents.add(content);
      // A deSEC edit has no comment field. Retain metadata on the matching record only.
      const comment = item.comments ? item.comments[index]?.content : comments.get(key + " " + content);
      const metadata =
        record.disabled || comment
          ? " ;" + JSON.stringify({ disabled: record.disabled, comments: comment })
          : "";
      lines.push(`${domain}. ${ttl} IN ${type} ${wire}${metadata}`);
    }
  }

  for (const [name, types] of owners) {
    check(!types.has("CNAME") || types.size === 1, `CNAME conflicts with other records at ${name}`);
  }
  return { lines, deletes };
}

export async function apply(client: Technitium, zone: string, changes: ReturnType<typeof plan>) {
  let changed = false;
  try {
    // Remove conflicting records first, so a batch can switch A to CNAME and vice versa.
    for (const { domain, type, fields } of changes.deletes) {
      await client.remove(zone, domain, type, fields);
      changed = true;
    }
    if (changes.lines.length) await client.replace(zone, changes.lines);
  } catch (error) {
    if (changed) throw new ApiError(502, "Partial update. Read the zone again before retrying.");
    throw error;
  }
}
