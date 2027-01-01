import { isIP } from "node:net";
import { ApiError, type ResourceRecord } from "./technitium";

export function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new ApiError(422, message);
}

// Internally use lowercase names without a trailing dot. The API uses absolute names.
export function nameOf(input: string, wildcard = false) {
  const name = input.replace(/\.$/, "").toLowerCase();
  const labels = name.split(".");
  check(
    name.length <= 253 &&
      labels.every((label, i) => (wildcard && i === 0 && label === "*") || /^[a-z0-9_-]{1,63}$/.test(label)),
    "Expected a valid ASCII DNS name",
  );
  return name;
}

export function newZoneName(input: string) {
  const zone = nameOf(input);
  check(
    !/^(?:0x[0-9a-f]+|\d+)(?:\.(?:0x[0-9a-f]+|\d+))*$/.test(zone),
    "Use the full reverse zone name instead of an address",
  );
  return zone;
}

function absolute(name: string) {
  return name.endsWith(".") ? name : name + ".";
}

function quote(bytes: Buffer) {
  let result = '"';
  for (const byte of bytes) {
    if (byte === 34 || byte === 92) result += "\\";
    result += byte < 32 || byte > 126 ? "\\" + String(byte).padStart(3, "0") : String.fromCharCode(byte);
  }
  return result + '"';
}

function strings(input: string) {
  const parts: Buffer[] = [];
  const quoted = /"((?:[^"\\]|\\.)*)"\s*/gy;
  let pos = 0;
  while (pos < input.length) {
    const match = quoted.exec(input);
    check(match, "Expected quoted DNS character strings");
    const bytes: number[] = [];
    for (const token of match[1]!.matchAll(/\\([0-9]{3})|\\(.)|([^\\]+)/gu)) {
      if (token[1]) {
        check(Number(token[1]) <= 255, "Invalid DNS byte escape");
        bytes.push(Number(token[1]));
      } else {
        const chunk = Buffer.from(token[2] ?? token[3]!);
        for (const byte of chunk) bytes.push(byte);
      }
    }
    parts.push(Buffer.from(bytes));
    pos = quoted.lastIndex;
  }
  check(parts.length, "Missing character string");
  return parts;
}

// Technitium's text parser retains some backslashes. RFC 3597 avoids double escaping.
function binary(parts: Buffer[]) {
  const bytes = Buffer.concat(parts);
  check(bytes.length <= 65535, "Record data is too long");
  return `\\# ${bytes.length} ${bytes.toString("hex")}`;
}

function uint(value: string, max = 65535) {
  check(/^\d+$/.test(value) && Number(value) <= max, "Invalid unsigned integer");
  return String(Number(value));
}

export const writable = new Set(["A", "AAAA", "CNAME", "DNAME", "NS", "PTR", "MX", "SRV", "TXT", "CAA"]);

export function encode(type: string, input: string) {
  check(!/[\r\n\0]/.test(input), "Unescaped control character in record");
  const text = input.trim();
  const fields: Record<string, string> = {};
  const target = (value: string) => (value === "." ? "." : nameOf(value) + ".");
  let content: string;
  let wire: string | undefined;
  switch (type) {
    case "A":
    case "AAAA":
      check(!text.includes("%") && isIP(text) === (type === "A" ? 4 : 6), `Invalid ${type} address`);
      content = type === "A" ? text : new URL(`http://[${text}]/`).hostname.slice(1, -1);
      fields.ipAddress = content;
      break;
    case "NS":
    case "PTR":
    case "CNAME":
    case "DNAME":
      content = target(text);
      if (type === "NS") fields.nameServer = content;
      if (type === "PTR") fields.ptrName = content;
      break;
    case "MX":
    case "SRV": {
      const parts = text.split(/\s+/);
      const keys = type === "MX" ? ["preference"] : ["priority", "weight", "port"];
      check(parts.length === keys.length + 1, `Invalid ${type} record`);
      const nums = keys.map((key, i) => (fields[key] = uint(parts[i]!)));
      const host = target(parts.at(-1)!);
      fields[type === "MX" ? "exchange" : "target"] = host;
      content = [...nums, host].join(" ");
      break;
    }
    case "TXT": {
      const parts = strings(text);
      check(
        parts.every((p) => p.length > 0 && p.length <= 255),
        "TXT strings must each contain 1–255 bytes",
      );
      content = parts.map(quote).join(" ");
      fields.characterStringsBase64 = parts.map((p) => p.toString("base64")).join(",");
      wire = binary(parts.flatMap((p) => [Buffer.from([p.length]), p]));
      break;
    }
    case "CAA": {
      const match = /^(\d+)\s+([a-zA-Z0-9]{1,255})\s+(.+)$/.exec(text);
      check(match, "Invalid CAA record");
      const parts = strings(match[3]!);
      check(parts.length === 1, "Expected one CAA value");
      const value = parts[0]!;
      check(
        value.length && value.every((b) => b >= 32 && b <= 126),
        "Expected a nonempty printable ASCII CAA value",
      );
      fields.flags = uint(match[1]!, 255);
      fields.tag = match[2]!;
      fields.value = value.toString();
      content = `${fields.flags} ${fields.tag} ${quote(value)}`;
      wire = binary([Buffer.from([Number(fields.flags), fields.tag.length]), Buffer.from(fields.tag), value]);
      break;
    }
    default:
      throw new ApiError(422, "Unsupported record type");
  }
  return { content, wire: wire ?? content, fields };
}

export function readContent(record: ResourceRecord) {
  const data = record.rData;
  const field = (key: string) => {
    const value = data[key];
    if (typeof value !== "number" && typeof value !== "string") {
      throw new ApiError(502, `Missing Technitium ${record.type} field ${key}`);
    }
    return String(value);
  };
  switch (record.type) {
    case "A":
    case "AAAA":
      return field("ipAddress");
    case "NS":
      return absolute(field("nameServer"));
    case "PTR":
      return absolute(field("ptrName"));
    case "CNAME":
      return absolute(field("cname"));
    case "DNAME":
      return absolute(field("dname"));
    case "MX":
      return field("preference") + " " + absolute(field("exchange"));
    case "SRV":
      return ["priority", "weight", "port"].map(field).join(" ") + " " + absolute(field("target"));
    case "CAA":
      return [field("flags"), field("tag"), quote(Buffer.from(field("value")))].join(" ");
    case "TXT": {
      const parts = data.characterStringsBase64;
      if (Array.isArray(parts) && parts.every((p) => typeof p === "string")) {
        return parts.map((p) => quote(Buffer.from(p, "base64"))).join(" ");
      }
      return quote(Buffer.from(field("text")));
    }
    case "SOA": {
      const mailbox = field("responsiblePerson").replace(
        /^(.+)@/,
        (_, local: string) => local.replaceAll(".", "\\.") + ".",
      );
      return [
        absolute(field("primaryNameServer")),
        absolute(mailbox),
        ...["serial", "refresh", "retry", "expire", "minimum"].map(field),
      ].join(" ");
    }
    default:
      return undefined;
  }
}

export interface RRSet {
  name: string;
  type: string;
  ttl: number;
  records: { content: string; disabled: boolean }[];
  comments: { content: string; account: string; modified_at: number }[];
}

export function group(records: ResourceRecord[], includeDisabled = true) {
  const sets = new Map<string, RRSet>();
  for (const record of records) {
    if (record.disabled && !includeDisabled) continue;
    const content = readContent(record);
    if (content === undefined) continue;
    const name = absolute(record.name.toLowerCase());
    const key = name + record.type;
    const set: RRSet = sets.get(key) ?? {
      name,
      type: record.type,
      ttl: record.ttl,
      records: [],
      comments: [],
    };
    set.records.push({ content, disabled: record.disabled });
    if (record.comments && !set.comments.some((c) => c.content === record.comments)) {
      set.comments.push({ content: record.comments, account: "", modified_at: 0 });
    }
    sets.set(key, set);
  }
  return sets;
}
