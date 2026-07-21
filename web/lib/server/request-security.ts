const buckets = new Map<string, { count: number; resetAt: number }>();

export function assertSameOrigin(request: Request): Response | null {
  const url = new URL(request.url);
  const origin = request.headers.get("origin");
  if (origin && origin !== url.origin) {
    return Response.json({ error: "Cross-origin request rejected" }, { status: 403 });
  }
  const fetchSite = request.headers.get("sec-fetch-site");
  if (fetchSite && !["same-origin", "none"].includes(fetchSite)) {
    return Response.json({ error: "Cross-site request rejected" }, { status: 403 });
  }
  return null;
}

export function enforceRateLimit(
  request: Request,
  scope: string,
  maximum: number,
  windowMs = 60_000,
): Response | null {
  const now = Date.now();
  const remote =
    request.headers.get("cf-connecting-ip") ??
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
    "local";
  const key = `${scope}:${remote}`;
  const current = buckets.get(key);
  if (!current || current.resetAt <= now) {
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    return null;
  }
  if (current.count >= maximum) {
    return Response.json(
      { error: "Too many requests, please try again later" },
      {
        status: 429,
        headers: {
          "Retry-After": String(Math.max(1, Math.ceil((current.resetAt - now) / 1000))),
          "Cache-Control": "no-store",
        },
      },
    );
  }
  current.count += 1;
  return null;
}

export async function readBoundedText(request: Request, maximumBytes: number): Promise<string> {
  const declared = Number(request.headers.get("content-length") ?? 0);
  if (declared > maximumBytes) throw new Error("Request payload too large");
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > maximumBytes) {
    throw new Error("Request payload too large");
  }
  return text;
}

export const noStoreHeaders = {
  "Cache-Control": "no-store, max-age=0",
  Pragma: "no-cache",
  "X-Content-Type-Options": "nosniff",
};
