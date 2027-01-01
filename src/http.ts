import { z } from "zod";
import { ApiError } from "./technitium";

export type Exclusive = (zone: string, operation: () => Promise<Response>) => Promise<Response>;

export async function body<T>(request: Request, schema: z.ZodType<T>) {
  const input: unknown = await request.json().catch(() => {
    throw new ApiError(400, "Expected a JSON body");
  });
  const result = schema.safeParse(input);
  if (!result.success) {
    const issue = result.error.issues[0]!;
    throw new ApiError(422, `${issue.path.join(".") || "body"} — ${issue.message}`);
  }
  return result.data;
}

export const empty = () => new Response(null, { status: 204 });

export function decodeSegment(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new ApiError(400, "Invalid URL encoding");
  }
}
