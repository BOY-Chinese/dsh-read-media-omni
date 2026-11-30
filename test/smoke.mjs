import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as plugin from "../lib/index.js";
import { API_PATH, SCRIPT_PATH, windowScript } from "../lib/config-window.js";
import { DEFAULT_ENDPOINT, DEFAULT_MODEL, mediaForPath, readMediaBytes, resolveConfig } from "../lib/core.js";
import { loadRuntimeSettings, settingsFilePath } from "../lib/runtime-settings.js";

const dshHome = await mkdtemp(join(tmpdir(), "omni-test-"));
process.env.DSH_HOME = dshHome;
delete process.env.NVIDIA_API_KEY;
const pngPath = join(dshHome, "pixel.png");
const wavPath = join(dshHome, "voice.wav");
const mp4Path = join(dshHome, "clip.mp4");
await writeFile(pngPath, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));
await writeFile(wavPath, Buffer.from("RIFF-test-WAVEfmt "));
await writeFile(mp4Path, Buffer.from("0000ftypmp42-test-video"));

const captured = [];
const registered = [];
const taps = [];
let credentialValue = "dsh-nvidia-key";
const webServer = {
  register: (route) => { registered.push(route); return () => {}; },
  tapIndex: (transform) => { taps.push(transform); return () => {}; }
};
const ctx = {
  get(service) {
    if (service === "webServer") return webServer;
    if (service === "credentials") return { resolve: async () => credentialValue === undefined ? undefined : { value: credentialValue, source: "file" } };
    return undefined;
  },
  tools: { register: (definition) => captured.push(definition) },
  systemPrompt: { section: () => {} },
  effect: (fn) => { fn(); return () => {}; },
  inject: (_services, fn) => fn(ctx)
};
plugin.apply(ctx, { pollIntervalMs: 100 });
assert.equal(plugin.name, "read-media-omni");
assert.equal(API_PATH, "/read-media-omni-config/api");
assert.equal(SCRIPT_PATH, "/read-media-omni-config/window.js");
assert.deepEqual(plugin.inject, ["tools", "systemPrompt"]);
assert.deepEqual(captured.map((tool) => tool.name), ["read_media_omni"]);
assert.equal(registered.length, 2);
assert.equal(taps.length, 1);
assert.ok(taps[0]("<html><body></body></html>").includes(SCRIPT_PATH));
const uiSource = windowScript();
new Function(uiSource); // Parse the actual browser script, not only its Node wrapper.
assert.ok(uiSource.includes("omni api 配置"));
assert.ok(uiSource.includes("请求 API 地址"));
assert.ok(uiSource.includes("API Key"));
assert.ok(uiSource.includes("请求模型名称"));
assert.ok(!uiSource.includes("nano-omni api"));

const apiRoute = registered.find((route) => route.path === API_PATH);
const scriptRoute = registered.find((route) => route.path === SCRIPT_PATH);
let scriptStatus = 0;
await scriptRoute.handler({ method: "GET" }, { writeHead: (status) => { scriptStatus = status; }, end: () => {} });
assert.equal(scriptStatus, 200);

function jsonReq(body, options = {}) {
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
  let index = 0;
  return {
    method: body === undefined ? "GET" : "POST",
    socket: { remoteAddress: options.remoteAddress ?? "127.0.0.1" },
    headers: body === undefined ? {} : { "content-type": options.contentType ?? "application/json", ...options.origin === undefined ? {} : { origin: options.origin } },
    [Symbol.asyncIterator]() {
      return { next: async () => index < chunks.length ? { value: chunks[index++], done: false } : { value: undefined, done: true } };
    }
  };
}
function jsonRes() {
  return {
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(body) { this.body = JSON.parse(body); }
  };
}

// Existing DSH credential is enough; the private key window is only a fallback.
let res = jsonRes();
await apiRoute.handler(jsonReq(), res);
assert.equal(res.body.configured, true);
assert.equal(res.body.endpoint, DEFAULT_ENDPOINT);
assert.equal(res.body.model, DEFAULT_MODEL);
assert.match(res.body.source, /DSH 凭据 NVIDIA_API_KEY/);
res = jsonRes();
await apiRoute.handler(jsonReq({ apiKey: "bad" }, { contentType: "text/plain" }), res);
assert.equal(res.status, 415);
res = jsonRes();
await apiRoute.handler(jsonReq({ apiKey: "bad" }, { origin: "https://evil.example" }), res);
assert.equal(res.status, 403);
res = jsonRes();
await apiRoute.handler(jsonReq({ apiKey: "file-key" }, { origin: "http://127.0.0.1:3080" }), res);
assert.equal(res.status, 200);
assert.equal(await readFile(join(dshHome, "read-media-omni.key"), "utf8"), "file-key");
assert.equal((await stat(join(dshHome, "read-media-omni.key"))).mode & 0o777, 0o600);
res = jsonRes();
await apiRoute.handler(jsonReq({ apiKey: "" }), res);
assert.equal(res.status, 200);
assert.match(res.body.source, /DSH 凭据/);

const requests = [];
const exec = { signal: new AbortController().signal, agent: { session: { header: { cwd: dshHome } } } };
function okResponse(content = "answer", finishReason = "stop") {
  return {
    ok: true, status: 200, statusText: "OK", headers: new Headers(),
    async json() { return { choices: [{ message: { content }, finish_reason: finishReason }], usage: { total_tokens: 10 } }; },
    async text() { return ""; }
  };
}
globalThis.fetch = async (url, options) => {
  requests.push({ url: String(url), options, body: options.body === undefined ? undefined : JSON.parse(options.body) });
  return okResponse();
};

const omni = captured[0];
const image = await omni.execute({ file_path: pngPath, question: "What color?" }, exec);
assert.equal(image.kind, "image");
assert.equal(image.model, DEFAULT_MODEL);
assert.equal(image.finishReason, "stop");
let body = requests.at(-1).body;
assert.equal(requests.at(-1).options.headers.Authorization, "Bearer dsh-nvidia-key");
assert.equal(body.model, DEFAULT_MODEL);
assert.equal(body.max_tokens, 16384);
assert.equal(body.stream, false);
assert.equal(body.temperature, 0.6);
assert.equal(body.top_p, 0.95);
assert.equal(body.reasoning_budget, 8192);
assert.equal(body.chat_template_kwargs.enable_thinking, true);
assert.equal(body.messages[0].content[1].type, "image_url");
assert.match(body.messages[0].content[1].image_url.url, /^data:image\/png;base64,/);

await omni.execute({ file_path: wavPath, question: "Transcribe verbatim." }, exec);
body = requests.at(-1).body;
assert.equal(body.messages[0].content[1].type, "audio_url");
assert.match(body.messages[0].content[1].audio_url.url, /^data:audio\/wav;base64,/);

await omni.execute({ file_path: mp4Path, question: "List events with timestamps." }, exec);
body = requests.at(-1).body;
assert.equal(body.messages[0].content[1].type, "video_url");
assert.match(body.messages[0].content[1].video_url.url, /^data:video\/mp4;base64,/);
assert.equal(body.chat_template_kwargs.use_audio_in_video, true);

const remoteUrl = "https://example.com/media/clip.mp4?download=1";
await omni.execute({ file_path: remoteUrl }, exec);
body = requests.at(-1).body;
assert.equal(body.messages[0].content[1].video_url.url, remoteUrl, "remote media must not be downloaded or base64-encoded locally");

await assert.rejects(omni.execute({ file_path: join(dshHome, "x.gif") }, exec), /supported/);
await assert.rejects(omni.execute({ file_path: "file:///tmp/x.mp4" }, exec), /file:\/\//);
await assert.rejects(omni.execute({ file_path: join(dshHome, "missing.png") }, exec), /cannot read/);
await assert.rejects(
  readMediaBytes(ctx, exec, resolveConfig({ maxVideoBytes: 2 }), mp4Path, mediaForPath(mp4Path)),
  /over the 2-byte video limit/
);

// Local floating-window key has explicit priority, then DSH credentials again.
res = jsonRes();
await apiRoute.handler(jsonReq({ apiKey: "file-key" }), res);
await omni.execute({ file_path: pngPath }, exec);
assert.equal(requests.at(-1).options.headers.Authorization, "Bearer file-key");
res = jsonRes();
await apiRoute.handler(jsonReq({ apiKey: "" }), res);
await omni.execute({ file_path: pngPath }, exec);
assert.equal(requests.at(-1).options.headers.Authorization, "Bearer dsh-nvidia-key");

// A 202 response is polled with the same credential until a terminal answer.
const requestId = "123e4567-e89b-42d3-a456-426614174000";
const pollRequests = [];
globalThis.fetch = async (url, options) => {
  pollRequests.push({ url: String(url), options });
  if (pollRequests.length < 3) return { ok: true, status: 202, statusText: "Accepted", headers: new Headers({ "NVCF-REQID": requestId }), async text() { return ""; } };
  return okResponse("<think>hidden reasoning</think>\n最终答案");
};
const polled = await omni.execute({ file_path: mp4Path }, exec);
assert.equal(polled.content, "最终答案", "reasoning block must not leak into the tool answer");
assert.equal(pollRequests.length, 3);
assert.equal(pollRequests[1].options.method, "GET");
assert.equal(pollRequests[1].url, `https://integrate.api.nvidia.com/v1/status/${requestId}`);
assert.equal(pollRequests[1].options.headers.Authorization, "Bearer dsh-nvidia-key");

// Provider and protocol errors stay actionable.
globalThis.fetch = async () => ({ ok: true, status: 202, statusText: "Accepted", headers: new Headers(), async text() { return ""; } });
await assert.rejects(omni.execute({ file_path: pngPath }, exec), /without the NVCF-REQID/);
globalThis.fetch = async () => ({ ok: false, status: 413, statusText: "Payload Too Large", headers: new Headers(), async text() { return "media too large"; } });
await assert.rejects(omni.execute({ file_path: mp4Path }, exec), /413 Payload Too Large — media too large/);
globalThis.fetch = async () => okResponse("<think>only reasoning</think>");
await assert.rejects(omni.execute({ file_path: pngPath }, exec), /only reasoning or empty text/);
globalThis.fetch = async () => okResponse("partial", "length");
const truncated = await omni.execute({ file_path: pngPath }, exec);
assert.equal(truncated.finishReason, "length");
assert.match(omni.output.render({}, truncated)[0].text, /may be incomplete/);

// Endpoint/model updates persist, preserve an omitted key, and affect the next call immediately.
res = jsonRes();
await apiRoute.handler(jsonReq({ apiKey: "file-key" }), res);
const customEndpoint = "https://omni.example.test/v1/chat/completions";
const customModel = "example/omni-vision-audio-video";
res = jsonRes();
await apiRoute.handler(jsonReq({ endpoint: customEndpoint, model: customModel }), res);
assert.equal(res.status, 200);
assert.equal(res.body.endpoint, customEndpoint);
assert.equal(res.body.model, customModel);
assert.equal(await readFile(join(dshHome, "read-media-omni.key"), "utf8"), "file-key", "omitting apiKey preserves the saved key");
const savedSettings = JSON.parse(await readFile(settingsFilePath(), "utf8"));
assert.deepEqual(savedSettings, { endpoint: customEndpoint, model: customModel });
assert.equal("apiKey" in savedSettings, false, "connection settings must never contain the key");
assert.equal((await stat(settingsFilePath())).mode & 0o777, 0o600);
const reloaded = loadRuntimeSettings(resolveConfig({}));
assert.equal(reloaded.endpoint, customEndpoint);
assert.equal(reloaded.model, customModel);
const customRequests = [];
globalThis.fetch = async (url, options) => {
  customRequests.push({ url: String(url), options, body: JSON.parse(options.body) });
  return okResponse();
};
const customResult = await omni.execute({ file_path: pngPath }, exec);
assert.equal(customRequests[0].url, customEndpoint);
assert.equal(customRequests[0].body.model, customModel);
assert.equal(customRequests[0].options.headers.Authorization, "Bearer file-key");
assert.equal(customResult.model, customModel);
res = jsonRes();
await apiRoute.handler(jsonReq({ endpoint: "file:///tmp/not-http" }), res);
assert.equal(res.status, 400);
res = jsonRes();
await apiRoute.handler(jsonReq(), res);
assert.equal(res.body.endpoint, customEndpoint, "invalid updates must not overwrite the working endpoint");
assert.equal(res.body.model, customModel);
res = jsonRes();
await apiRoute.handler(jsonReq({ apiKey: "" }), res);

credentialValue = undefined;
await assert.rejects(omni.execute({ file_path: pngPath }, exec), /no omni API key configured/);

await rm(dshHome, { recursive: true, force: true });
console.log("SMOKE OK — media, credentials, editable/persistent endpoint+model, config window, limits, errors, and 202 polling");
