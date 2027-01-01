import { z } from "zod";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const zoneSchema = z.object({
  name: z.string(),
  type: z.string(),
  internal: z.boolean().optional(),
  dnssecStatus: z.string().optional(),
  soaSerial: z.number().optional(),
  lastModified: z.string().optional(),
});

const recordSchema = z.object({
  name: z.string(),
  type: z.string(),
  ttl: z.number(),
  disabled: z.boolean().default(false),
  comments: z.string().optional(),
  lastModified: z.string().optional(),
  rData: z.record(z.string(), z.unknown()),
});

export type Zone = z.infer<typeof zoneSchema>;
export type ResourceRecord = z.infer<typeof recordSchema>;

export function visible(zone: Zone) {
  return (
    !zone.internal &&
    zone.name !== "" &&
    zone.name !== "." &&
    (zone.type === "Primary" || zone.type === "Secondary")
  );
}

const envelope = z.object({
  status: z.string(),
  errorMessage: z.string().optional(),
  response: z.unknown().optional(),
});

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new ApiError(502, "Unexpected Technitium response");
  return result.data;
}

export class Technitium {
  constructor(
    private readonly base: string,
    private readonly token: string,
    private readonly allowUntrustedTls = false,
  ) {}

  private async request(path: string, fields: Record<string, string>, records?: string, timeoutMs = 15_000) {
    const params = new URLSearchParams(fields);
    const url = this.base + "/api/" + path + (records ? "?" + params : "");
    const signal = AbortSignal.timeout(timeoutMs);
    let body: unknown;
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: "Bearer " + this.token,
          "Content-Type": records ? "text/plain" : "application/x-www-form-urlencoded",
        },
        body: records ?? params,
        signal,
        redirect: "error",
        tls: { rejectUnauthorized: !this.allowUntrustedTls },
      });
      if (response.status === 401) throw new ApiError(401, "Invalid API key");
      if (response.status === 403) throw new ApiError(403, "Insufficient Technitium permissions");
      if (!response.ok) throw new Error();
      body = await response.json();
    } catch (error) {
      if (error instanceof ApiError) throw error;
      if (signal.aborted) throw new ApiError(504, "Technitium request timed out");
      throw new ApiError(502, "Technitium request failed");
    }
    const result = parse(envelope, body);
    if (result.status === "ok") return result.response;
    if (result.status === "invalid-token") throw new ApiError(401, "Invalid API key");
    const message = result.errorMessage ?? "";
    if (/no such zone/i.test(message)) throw new ApiError(404, "Zone not found");
    if (/access (was )?denied/i.test(message)) throw new ApiError(403, "Insufficient Technitium permissions");
    if (/zone already exists/i.test(message)) throw new ApiError(409, "Zone already exists");
    if (
      result.status === "error" &&
      !["zones/list", "zones/records/get", "user/session/get"].includes(path)
    ) {
      throw new ApiError(422, `Technitium rejected the ${path} operation`);
    }
    throw new ApiError(502, "Unexpected Technitium response");
  }

  async checkSession(timeoutMs?: number) {
    await this.request("user/session/get", {}, undefined, timeoutMs);
  }

  async list() {
    const data = await this.request("zones/list", {});
    return parse(z.object({ zones: z.array(zoneSchema) }), data).zones.filter(visible);
  }

  async get(zone: string) {
    const data = await this.request("zones/records/get", { zone, domain: zone, listZone: "true" });
    const result = parse(z.object({ zone: zoneSchema, records: z.array(recordSchema) }), data);
    // records/get can return the closest parent for a missing child zone.
    if (!visible(result.zone) || result.zone.name.toLowerCase() !== zone) {
      throw new ApiError(404, "Zone not found");
    }
    return result;
  }

  create(zone: string) {
    return this.request("zones/create", { zone, type: "Primary" });
  }

  delete(zone: string) {
    return this.request("zones/delete", { zone });
  }

  replace(zone: string, lines: string[]) {
    return this.request(
      "zones/import",
      {
        zone,
        overwrite: "true",
        overwriteZone: "false",
        overwriteSoaSerial: "false",
      },
      lines.join("\n") + "\n",
    );
  }

  remove(zone: string, domain: string, type: string, fields: Record<string, string>) {
    return this.request("zones/records/delete", { zone, domain, type, ...fields });
  }
}
