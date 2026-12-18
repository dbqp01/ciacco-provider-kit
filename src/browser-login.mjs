import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";

const CANDIDATES = [
  process.env.CIACCO_BROWSER_PATH,
  process.env.BROWSER_PATH,
  "C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe",
  "C:\\Program Files (x86)\\BraveSoftware\\Brave-Browser\\Application\\brave.exe",
  path.join(process.env.LOCALAPPDATA || "", "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "/usr/bin/brave-browser",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
].filter(Boolean);

function findBrowser(env = process.env) {
  const override = env.CIACCO_BROWSER_PATH?.trim();
  if (override) return override;
  return CANDIDATES.find((candidate) => fs.existsSync(candidate)) || null;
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

class CdpClient {
  constructor(url) {
    this.url = url;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.socket = null;
  }

  async connect() {
    if (typeof WebSocket !== "function") {
      throw new Error("Este Node no expone WebSocket; usa Node 22 o superior.");
    }
    this.socket = new WebSocket(this.url);
    await new Promise((resolve, reject) => {
      this.socket.addEventListener("open", resolve, { once: true });
      this.socket.addEventListener(
        "error",
        () => reject(new Error("No se pudo conectar al navegador temporal.")),
        { once: true },
      );
    });
    this.socket.addEventListener("message", (event) => {
      let message;
      try {
        message = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (message.id) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        if (message.error) pending.reject(new Error(message.error.message || "CDP error"));
        else pending.resolve(message.result || {});
        return;
      }
      if (message.method) {
        for (const listener of this.listeners.get(message.method) || []) {
          listener(message.params || {});
        }
      }
    });
  }

  send(method, params = {}) {
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  on(method, listener) {
    const listeners = this.listeners.get(method) || [];
    listeners.push(listener);
    this.listeners.set(method, listeners);
  }

  close() {
    try {
      this.socket?.close();
    } catch {}
  }
}

export async function captureInTemporaryBrowser({
  url,
  inspect,
  timeoutMs = 300_000,
  env = process.env,
  headless = false,
}) {
  const browser = findBrowser(env);
  if (!browser) {
    throw new Error(
      "No se encontró Brave, Edge ni Chrome. Define CIACCO_BROWSER_PATH.",
    );
  }
  const port = await freePort();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "ciacco-auth-browser-"));
  const args = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-sync",
    "--new-window",
    ...(headless ? ["--headless=new"] : []),
    url,
  ];
  const child = spawn(browser, args, { stdio: "ignore", windowsHide: headless });
  let cdp = null;
  try {
    let target = null;
    const deadline = Date.now() + Math.min(timeoutMs, 15_000);
    while (Date.now() < deadline) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
        target = list.find((entry) => entry.type === "page" && entry.webSocketDebuggerUrl);
        if (target) break;
      } catch {}
      if (child.exitCode !== null) break;
      await wait(150);
    }
    if (!target) throw new Error("El navegador temporal no abrió una pestaña.");
    cdp = new CdpClient(target.webSocketDebuggerUrl);
    await cdp.connect();
    await cdp.send("Network.enable");
    await cdp.send("Runtime.enable");

    const responses = [];
    cdp.on("Network.responseReceived", (event) => {
      const responseUrl = event?.response?.url || "";
      if (!/\/user\/login\b|\/user\/get\b|oauth|token/i.test(responseUrl)) return;
      cdp
        .send("Network.getResponseBody", { requestId: event.requestId })
        .then((body) => responses.push({ url: responseUrl, body: body.body || "" }))
        .catch(() => {});
    });

    const until = Date.now() + timeoutMs;
    while (Date.now() < until && child.exitCode === null) {
      const cookies = (await cdp.send("Network.getAllCookies").catch(() => ({ cookies: [] }))).cookies || [];
      let storage = null;
      const storageResult = await cdp
        .send("Runtime.evaluate", {
          expression: `JSON.stringify({
            localStorage: Object.fromEntries(Object.entries(localStorage)),
            sessionStorage: Object.fromEntries(Object.entries(sessionStorage)),
          })`,
          returnByValue: true,
          awaitPromise: true,
        })
        .catch(() => null);
      if (storageResult?.result?.value) {
        try {
          storage = JSON.parse(storageResult.result.value);
        } catch {}
      }
      const match = await inspect({ cookies, storage, responses });
      if (match) {
        await cdp.send("Browser.close").catch(() => {});
        return match;
      }
      await wait(800);
    }
    throw new Error("El inicio de sesión en el navegador agotó el tiempo.");
  } finally {
    cdp?.close();
    if (child.exitCode === null) {
      child.kill();
      await Promise.race([once(child, "exit"), wait(1_500)]);
    }
    fs.rmSync(profile, { recursive: true, force: true });
  }
}
