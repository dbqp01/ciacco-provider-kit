import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function pluginDataDir(pluginId, env = process.env, platform = process.platform) {
  const tokenRoot = env.CIACCO_PLUGIN_TOKEN_DIR?.trim();
  if (tokenRoot) return path.join(tokenRoot, pluginId);
  const pluginData = env.CIACCO_PLUGIN_DATA_DIR?.trim();
  if (pluginData) return pluginData;
  if (platform === "win32") {
    const roaming = env.APPDATA?.trim() || env.LOCALAPPDATA?.trim();
    if (!roaming) throw new Error("APPDATA no está definido");
    return path.join(roaming, "Ciacco", "plugins", pluginId);
  }
  const xdg = env.XDG_DATA_HOME?.trim();
  const base = xdg || path.join(os.homedir(), ".local", "share");
  return path.join(base, "ciacco", "plugins", pluginId);
}

export function ensureDataDir(directory) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  return directory;
}

export function writePrivateAtomic(filePath, content) {
  const directory = path.dirname(filePath);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = path.join(
    directory,
    `.${path.basename(filePath)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    fs.writeFileSync(temporary, content, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(temporary, filePath);
    if (process.platform !== "win32") fs.chmodSync(filePath, 0o600);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}

export function loadOrCreateSidecarToken({
  dataDir,
  origin,
  pluginId,
  prefix = pluginId.slice(0, 3),
}) {
  const tokenPattern = new RegExp(`^${prefix}_[a-f0-9]{64}$`);
  const file = path.join(dataDir, "sidecar.json");
  let current = null;
  try {
    current = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {}
  if (
    current?.pluginId === pluginId &&
    current?.origin === origin &&
    typeof current?.token === "string" &&
    tokenPattern.test(current.token)
  ) {
    return current.token;
  }
  const token = `${prefix}_${randomBytes(32).toString("hex")}`;
  ensureDataDir(dataDir);
  writePrivateAtomic(
    file,
    `${JSON.stringify({ pluginId, origin, token }, null, 2)}\n`,
  );
  return token;
}

export function bearerToken(request) {
  const raw = request?.headers?.authorization;
  if (typeof raw !== "string" || raw.length > 8192) return null;
  const match = /^Bearer\s+(.+)$/i.exec(raw.trim());
  return match ? match[1].trim() : null;
}
