import { timingSafeEqual } from "node:crypto";

export class ProviderError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = "ProviderError";
    this.status = status;
    this.code = code;
  }
}

export function sendJson(response, status, payload) {
  if (response.headersSent) return;
  const body = Buffer.from(JSON.stringify(payload));
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(body.length),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(body);
}

export function sendError(response, status, code, message) {
  sendJson(response, status, { error: { code, message } });
}

export function methodNotAllowed(response, allowed) {
  response.setHeader("Allow", allowed);
  sendError(response, 405, "method_not_allowed", "Método no permitido");
}

export function tokensMatch(actual, expected) {
  if (typeof actual !== "string" || typeof expected !== "string") return false;
  const left = Buffer.from(actual);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

export async function readJsonBody(request, maxBytes = 64 * 1024) {
  const contentType = String(request.headers["content-type"] || "").toLowerCase();
  if (!contentType.startsWith("application/json")) {
    throw new ProviderError(
      415,
      "unsupported_media_type",
      "Se requiere application/json",
    );
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) {
      throw new ProviderError(413, "payload_too_large", "El cuerpo es demasiado grande");
    }
    chunks.push(chunk);
  }
  if (size === 0) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed
      : {};
  } catch {
    throw new ProviderError(400, "invalid_json", "El cuerpo JSON no es válido");
  }
}

export async function readLimitedJson(response, maxBytes = 4 * 1024 * 1024) {
  const contentType = String(response.headers.get("content-type") || "");
  if (!contentType.toLowerCase().includes("json")) {
    await response.body?.cancel().catch(() => {});
  }
  const length = Number(response.headers.get("content-length"));
  if (Number.isFinite(length) && length > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new ProviderError(502, "response_too_large", "La respuesta del proveedor es demasiado grande");
  }
  const body = await response.text();
  if (Buffer.byteLength(body, "utf8") > maxBytes) {
    throw new ProviderError(502, "response_too_large", "La respuesta del proveedor es demasiado grande");
  }
  try {
    return body ? JSON.parse(body) : {};
  } catch {
    throw new ProviderError(502, "invalid_json", "El proveedor devolvió JSON inválido");
  }
}

export async function fetchJson(url, init = {}, options = {}) {
  const timeoutMs = options.timeoutMs || 15_000;
  const maxBytes = options.maxBytes || 4 * 1024 * 1024;
  const response = await fetch(url, {
    ...init,
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new ProviderError(
      response.status === 404 ? 404 : response.status === 429 ? 429 : 502,
      response.status === 404
        ? "not_available"
        : response.status === 429
          ? "rate_limited"
          : "upstream_error",
      `El proveedor respondió HTTP ${response.status}`,
    );
  }
  return readLimitedJson(response, maxBytes);
}
