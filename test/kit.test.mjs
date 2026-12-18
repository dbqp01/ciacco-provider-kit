import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  ProviderError,
  loadOrCreateSidecarToken,
  parseContentRange,
  parseRangeHeader,
  pluginDataDir,
  readLimitedJson,
  tokensMatch,
  bestYoutubeMatch,
  ManagedYoutubeBridge,
} from "../src/index.mjs";

test("loopback range parsing handles bounded, suffix and invalid ranges", () => {
  assert.deepEqual(parseRangeHeader("bytes=10-19"), {
    kind: "bounded",
    start: 10,
    end: 19,
  });
  assert.deepEqual(parseRangeHeader("bytes=10-"), {
    kind: "bounded",
    start: 10,
    end: null,
  });
  assert.deepEqual(parseRangeHeader("bytes=-100"), {
    kind: "suffix",
    length: 100,
  });
  assert.throws(() => parseRangeHeader("bytes=20-10"));
  assert.deepEqual(parseContentRange("bytes 0-99/1000"), {
    start: 0,
    end: 99,
    total: 1000,
  });
});

test("sidecar credential is private, scoped and reusable", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "ciacco-kit-runtime-"));
  try {
    const token = loadOrCreateSidecarToken({
      dataDir: directory,
      origin: "http://127.0.0.1:7999",
      pluginId: "fixture",
      prefix: "fix",
    });
    assert.match(token, /^fix_[a-f0-9]{64}$/);
    const same = loadOrCreateSidecarToken({
      dataDir: directory,
      origin: "http://127.0.0.1:7999",
      pluginId: "fixture",
      prefix: "fix",
    });
    assert.equal(same, token);
    const record = JSON.parse(fs.readFileSync(path.join(directory, "sidecar.json"), "utf8"));
    assert.equal(record.origin, "http://127.0.0.1:7999");
    assert.equal(tokensMatch(token, record.token), true);
    assert.equal(tokensMatch(token, `${token}x`), false);
    assert.equal(pluginDataDir("fixture", { CIACCO_PLUGIN_TOKEN_DIR: directory }), path.join(directory, "fixture"));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("ProviderError carries the closed provider status and code", () => {
  const error = new ProviderError(403, "subscription_required", "Plan insuficiente");
  assert.equal(error.status, 403);
  assert.equal(error.code, "subscription_required");
});

test("YouTube matching requires the same recording and duration", () => {
  const wanted = {
    title: "One More Time",
    artists: ["Daft Punk"],
    durationMs: 320_357,
  };
  const match = bestYoutubeMatch(wanted, [
    {
      kind: "track",
      remoteId: "live",
      title: "One More Time Live",
      artists: ["Daft Punk"],
      durationMs: 430_000,
    },
    {
      kind: "track",
      remoteId: "exact",
      title: "One More Time (Official Audio)",
      artists: ["Daft Punk"],
      durationMs: 321_000,
    },
  ]);
  assert.equal(match?.candidate.remoteId, "exact");
  assert.equal(
    bestYoutubeMatch(wanted, [
      {
        kind: "track",
        remoteId: "wrong",
        title: "One More Time",
        artists: ["Someone Else"],
        durationMs: 320_000,
      },
    ]),
    null,
  );
});

test("limited JSON parsing accepts the text/javascript content type used by iTunes", async () => {
  const parsed = await readLimitedJson(
    new Response('{"results":[{"trackName":"ok"}]}', {
      headers: { "Content-Type": "text/javascript; charset=utf-8" },
    }),
  );
  assert.equal(parsed.results[0].trackName, "ok");
});

test("managed YouTube bridge keeps readiness without polling health on every track", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "ciacco-kit-youtube-"));
  let healthCalls = 0;
  let searchCalls = 0;
  const client = {
    baseUrl: "http://127.0.0.1:1",
    token: "ytm_ready",
    configure() {},
    async health() {
      healthCalls += 1;
      return { status: "ok" };
    },
    async search() {
      searchCalls += 1;
      return [
        {
          kind: "track",
          remoteId: "video1",
          title: "One More Time",
          artists: ["Daft Punk"],
          durationMs: 320_357,
        },
      ];
    },
    async resolve() {
      return { url: "http://127.0.0.1:1/audio", source: "YouTube Music (coincidencia)" };
    },
  };
  try {
    const bridge = new ManagedYoutubeBridge({ dataDir: directory, env: {}, client });
    const track = {
      remoteId: "sp1",
      title: "One More Time",
      artists: ["Daft Punk"],
      durationMs: 320_357,
    };
    await bridge.resolveTrack(track, "normal");
    await bridge.resolveTrack(track, "normal");
    assert.equal(healthCalls, 1);
    assert.equal(searchCalls, 1);
    await bridge.close();
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
