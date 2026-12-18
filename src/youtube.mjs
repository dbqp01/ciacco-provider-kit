import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

const REQUEST_TIMEOUT_MS = 12_000;
const MAX_JSON_BYTES = 512 * 1024;
const POSITIVE_CACHE_MS = 6 * 60 * 60 * 1000;
const NEGATIVE_CACHE_MS = 5 * 60 * 1000;
const MAX_CACHE_ENTRIES = 512;
const VERSION_WORDS = new Set([
  "live",
  "acoustic",
  "instrumental",
  "karaoke",
  "cover",
  "remix",
  "sped",
  "nightcore",
]);

export class YoutubeError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = "YoutubeError";
    this.status = status;
    this.code = code;
  }
}

function normalizeText(value) {
  return String(value || "")
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function normalizeTitle(value) {
  return normalizeText(value)
    .replace(/\bofficial\s+(music\s+)?video\b/g, " ")
    .replace(/\bofficial\s+audio\b/g, " ")
    .replace(/\blyric\s+video\b/g, " ")
    .replace(/\blyrics\b/g, " ")
    .replace(/\bvisualizer\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function words(value) {
  return new Set(normalizeText(value).split(" ").filter(Boolean));
}

function diceSimilarity(left, right) {
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const token of left) {
    if (right.has(token)) shared += 1;
  }
  return (2 * shared) / (left.size + right.size);
}

function titleSimilarity(wanted, candidate) {
  const left = normalizeTitle(wanted);
  const right = normalizeTitle(candidate);
  if (!left || !right) return 0;
  const leftWords = new Set(left.split(" "));
  const rightWords = new Set(right.split(" "));
  const leftVersions = [...leftWords].filter((word) => VERSION_WORDS.has(word)).sort().join(" ");
  const rightVersions = [...rightWords].filter((word) => VERSION_WORDS.has(word)).sort().join(" ");
  if (leftVersions !== rightVersions) return 0;
  if (left === right) return 1;
  const shared = [...leftWords].filter((word) => rightWords.has(word)).length;
  if (shared === 0) return 0;
  const ifContained =
    left.includes(right) || right.includes(left)
      ? 0.82 + 0.1 * (Math.min(leftWords.size, rightWords.size) / Math.max(leftWords.size, rightWords.size))
      : 0;
  return Math.max(ifContained, diceSimilarity(leftWords, rightWords));
}

function artistNames(item) {
  const values = Array.isArray(item?.artists)
    ? item.artists
    : Array.isArray(item?.artist)
      ? item.artist
      : [item?.artist];
  return values
    .map((artist) => (typeof artist === "string" ? artist : artist?.name))
    .map(normalizeText)
    .filter(Boolean);
}

function artistSimilarity(wantedArtists, candidateArtists) {
  const left = wantedArtists.map(normalizeText).filter(Boolean);
  const right = candidateArtists.map(normalizeText).filter(Boolean);
  if (left.length === 0 || right.length === 0) return 0.5;
  let best = 0;
  for (const wanted of left) {
    const wantedWords = new Set(wanted.split(" "));
    for (const candidate of right) {
      const candidateWords = new Set(candidate.split(" "));
      let value = diceSimilarity(wantedWords, candidateWords);
      if (wanted === candidate) value = 1;
      else if (wanted.includes(candidate) || candidate.includes(wanted)) value = Math.max(value, 0.78);
      best = Math.max(best, value);
    }
  }
  return best;
}

function durationScore(wantedMs, candidateMs) {
  const wanted = Number(wantedMs || 0);
  const candidate = Number(candidateMs || 0);
  if (wanted <= 0 || candidate <= 0) return 0.5;
  const difference = Math.abs(wanted - candidate);
  const tolerance = Math.max(8_000, wanted * 0.05);
  if (difference > tolerance) return null;
  return Math.max(0.55, 1 - (difference / tolerance) * 0.45);
}

export function scoreYoutubeMatch(track, candidate) {
  if (!candidate || candidate.kind !== "track" || !candidate.remoteId) return null;
  const title = titleSimilarity(track.title, candidate.title);
  if (title < 0.74) return null;
  const artists = artistSimilarity(
    Array.isArray(track.artists) ? track.artists : [],
    artistNames(candidate),
  );
  if (artists < 0.55) return null;
  const duration = durationScore(track.durationMs, candidate.durationMs);
  if (duration === null) return null;
  const score = title * 0.62 + artists * 0.28 + duration * 0.1;
  if (score < 0.78) return null;
  return {
    candidate,
    score,
    titleSimilarity: title,
    artistSimilarity: artists,
    durationScore: duration,
  };
}

export function bestYoutubeMatch(track, candidates) {
  let best = null;
  for (const candidate of Array.isArray(candidates) ? candidates : []) {
    const scored = scoreYoutubeMatch(track, candidate);
    if (!scored) continue;
    if (
      !best ||
      scored.score > best.score + 0.02 ||
      (Math.abs(scored.score - best.score) <= 0.02 &&
        scored.durationScore > best.durationScore)
    ) {
      best = scored;
    }
  }
  return best;
}

async function readJson(response, maxBytes = MAX_JSON_BYTES) {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel();
    throw new YoutubeError(502, "response_too_large", "El bridge de YouTube devolvió una respuesta demasiado grande.");
  }
  const text = await response.text();
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new YoutubeError(502, "response_too_large", "El bridge de YouTube devolvió una respuesta demasiado grande.");
  }
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    throw new YoutubeError(502, "invalid_json", "El bridge de YouTube devolvió JSON inválido.");
  }
}

export class YoutubeBridgeClient {
  constructor({ baseUrl, token, fetch: fetchImpl = globalThis.fetch } = {}) {
    this.baseUrl = String(baseUrl || "").replace(/\/+$/, "");
    this.token = String(token || "");
    this.fetch = fetchImpl;
  }

  configure(baseUrl, token) {
    this.baseUrl = String(baseUrl || "").replace(/\/+$/, "");
    this.token = String(token || "");
  }

  async request(pathname, { method = "GET", body } = {}) {
    if (!this.baseUrl || !this.token) {
      throw new YoutubeError(
        503,
        "not_configured",
        "El motor de audio de YouTube todavía no está disponible.",
      );
    }
    let response;
    try {
      response = await this.fetch(`${this.baseUrl}${pathname}`, {
        method,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers: {
          Authorization: `Bearer ${this.token}`,
          Accept: "application/json",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      throw new YoutubeError(
        503,
        "temporarily_unavailable",
        "No se pudo contactar con el motor de audio de YouTube.",
      );
    }
    const payload = await readJson(response);
    if (!response.ok) {
      const code =
        response.status === 429
          ? "rate_limited"
          : response.status === 404
            ? "not_available"
            : "upstream_error";
      throw new YoutubeError(
        response.status === 429 ? 429 : response.status === 404 ? 404 : 502,
        code,
        "El motor de audio de YouTube no pudo completar la solicitud.",
      );
    }
    return payload;
  }

  async health() {
    return this.request("/v1/health");
  }

  async search(query) {
    const params = new URLSearchParams({
      q: query,
      kind: "track",
      page: "0",
    });
    const payload = await this.request(`/v1/search?${params}`);
    return Array.isArray(payload.items) ? payload.items : [];
  }

  async resolve(remoteId, quality) {
    const payload = await this.request("/v1/streams/resolve", {
      method: "POST",
      body: { remoteId, quality: quality || "normal" },
    });
    if (
      typeof payload.url !== "string" ||
      !/^https?:\/\//i.test(payload.url) ||
      (payload.headers !== undefined &&
        (payload.headers === null ||
          typeof payload.headers !== "object" ||
          Array.isArray(payload.headers)))
    ) {
      throw new YoutubeError(
        502,
        "invalid_response",
        "El motor de audio de YouTube devolvió un stream inválido.",
      );
    }
    return {
      url: payload.url,
      headers: payload.headers || {},
      ...(typeof payload.mime === "string" ? { mime: payload.mime } : {}),
      ...(Number.isFinite(Number(payload.bitrate))
        ? { bitrate: Number(payload.bitrate) }
        : {}),
      source: "YouTube Music (coincidencia)",
    };
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const socket = net.createServer();
    socket.once("error", reject);
    socket.listen(0, "127.0.0.1", () => {
      const { port } = socket.address();
      socket.close(() => resolve(port));
    });
  });
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function siblingBinary(env) {
  const explicit = env.CIACCO_YTM_BRIDGE_BIN?.trim() || env.YTM_BRIDGE_BIN?.trim();
  if (explicit) return explicit;
  const executable = process.platform === "win32" ? "ciacco-ytm-bridge.exe" : "ciacco-ytm-bridge";
  return path.join(path.dirname(process.execPath), executable);
}

function siblingYoutubeCredential(dataDir) {
  try {
    const pluginsRoot = path.dirname(dataDir);
    const record = JSON.parse(
      fs.readFileSync(path.join(pluginsRoot, "ytm-bridge", "sidecar.json"), "utf8"),
    );
    if (
      record?.pluginId === "ytm-bridge" &&
      typeof record.origin === "string" &&
      /^http:\/\/127\.0\.0\.1:\d+$/.test(record.origin) &&
      typeof record.token === "string" &&
      /^ytm_[a-f0-9]{64}$/.test(record.token)
    ) {
      return { baseUrl: record.origin, token: record.token };
    }
  } catch {}
  return null;
}

export class ManagedYoutubeBridge {
  constructor({
    dataDir,
    env = process.env,
    client = new YoutubeBridgeClient(),
  }) {
    this.dataDir = dataDir;
    this.env = env;
    this.client = client;
    this.child = null;
    this.starting = null;
    this.ready = false;
    this.cache = new Map();
  }

  cacheKey(track) {
    return [
      track.remoteId,
      normalizeTitle(track.title),
      (track.artists || []).map(normalizeText).sort().join(","),
      Number(track.durationMs || 0),
    ].join("|");
  }

  async ensureReady() {
    if (this.ready && this.client.baseUrl && this.client.token) {
      return this.client;
    }
    if (this.client.baseUrl && this.client.token) {
      try {
        await this.client.health();
        this.ready = true;
        return this.client;
      } catch {
        this.ready = false;
        this.client.configure("", "");
      }
    }
    const explicitUrl = this.env.SPOTIFY_YTM_URL?.trim();
    const explicitToken = this.env.SPOTIFY_YTM_TOKEN?.trim();
    if (explicitUrl && explicitToken) {
      this.client.configure(explicitUrl, explicitToken);
      await this.client.health();
      this.ready = true;
      return this.client;
    }
    const sibling = siblingYoutubeCredential(this.dataDir);
    if (sibling) {
      this.client.configure(sibling.baseUrl, sibling.token);
      try {
        await this.client.health();
        this.ready = true;
        return this.client;
      } catch {
        this.ready = false;
        this.client.configure("", "");
      }
    }
    if (this.starting) return this.starting;
    this.starting = this.startPrivateBridge()
      .finally(() => {
        this.starting = null;
      });
    return this.starting;
  }

  async startPrivateBridge() {
    const binary = siblingBinary(this.env);
    if (!binary || !fs.existsSync(binary)) {
      throw new YoutubeError(
        503,
        "not_configured",
        "Falta el motor auxiliar de YouTube Music. Actualiza o reinstala el plugin de Spotify desde el catálogo.",
      );
    }
    const port = await freePort();
    const token = `ytm_${randomBytes(32).toString("hex")}`;
    const origin = `http://127.0.0.1:${port}`;
    const ownDir = path.join(this.dataDir, "youtube-bridge");
    const child = spawn(binary, ["serve"], {
      env: {
        ...this.env,
        YTM_BRIDGE_BIND: `127.0.0.1:${port}`,
        YTM_BRIDGE_TOKEN: token,
        YTM_BRIDGE_TOKEN_DIR: path.join(ownDir, "token"),
        YTM_BRIDGE_CACHE_DIR: path.join(ownDir, "cache"),
      },
      stdio: "ignore",
      windowsHide: true,
    });
    let spawnFailed = false;
    child.once("error", () => {
      spawnFailed = true;
    });
    this.child = child;
    const client = new YoutubeBridgeClient({ baseUrl: origin, token, fetch: this.client.fetch });
    this.client.configure(origin, token);
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline) {
      if (spawnFailed || child.exitCode !== null) {
        this.ready = false;
        throw new YoutubeError(
          503,
          "temporarily_unavailable",
          "El motor auxiliar de YouTube Music se cerró al arrancar.",
        );
      }
      try {
        await client.health();
        this.ready = true;
        return this.client;
      } catch {
        await wait(180);
      }
    }
    await this.close();
    this.ready = false;
    throw new YoutubeError(
      503,
      "temporarily_unavailable",
      "El motor auxiliar de YouTube Music no respondió a tiempo.",
    );
  }

  async resolveTrack(track, quality) {
    const key = this.cacheKey(track);
    const cached = this.cache.get(key);
    if (cached && cached.expiresAt > Date.now()) {
      if (cached.error) throw new YoutubeError(404, "not_available", cached.error);
      return this.resolveRemote(cached.remoteId, quality);
    }
    const client = await this.ensureReady();
    const artist = Array.isArray(track.artists) ? track.artists[0] || "" : "";
    const query = [track.title, artist, "audio"].filter(Boolean).join(" ").slice(0, 240);
    const candidates = await client.search(query);
    const match = bestYoutubeMatch(track, candidates);
    if (!match) {
      const message =
        "No se encontró una coincidencia segura en YouTube Music; no se reproduce una pista distinta.";
      this.remember(key, { error: message, expiresAt: Date.now() + NEGATIVE_CACHE_MS });
      throw new YoutubeError(404, "not_available", message);
    }
    this.remember(key, {
      remoteId: match.candidate.remoteId,
      expiresAt: Date.now() + POSITIVE_CACHE_MS,
    });
    return this.resolveRemote(match.candidate.remoteId, quality);
  }

  async resolveRemote(remoteId, quality) {
    const client = await this.ensureReady();
    try {
      return await client.resolve(remoteId, quality);
    } catch (error) {
      if (!(error instanceof YoutubeError) || error.code !== "temporarily_unavailable") {
        throw error;
      }
      this.ready = false;
      this.client.configure("", "");
      const retry = await this.ensureReady();
      return retry.resolve(remoteId, quality);
    }
  }

  remember(key, value) {
    if (this.cache.size >= MAX_CACHE_ENTRIES) {
      const first = this.cache.keys().next().value;
      if (first !== undefined) this.cache.delete(first);
    }
    this.cache.set(key, value);
  }

  async close() {
    this.ready = false;
    const child = this.child;
    this.child = null;
    if (!child || child.exitCode !== null) return;
    child.kill();
    await Promise.race([
      new Promise((resolve) => child.once("exit", resolve)),
      wait(1_500),
    ]);
  }
}
