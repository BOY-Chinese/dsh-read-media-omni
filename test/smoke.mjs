// Smoke test for dsh-read-image: tool end to end plus the floating config
// window (routes, save/clear, key priority) with stubs — no real network.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as plugin from "../lib/index.js";
import { API_PATH, SCRIPT_PATH, injectWindowLoader, keyStatus, mountConfigWindow, windowScript } from "../lib/config-window.js";

// Isolated DSH home so the real ~/.dsh/read-image.key never interferes.
const dshHome = await mkdtemp(join(tmpdir(), "ric-test-"));
process.env.DSH_HOME = dshHome;

// 1x1 red PNG (valid magic + minimal IHDR/IDAT/IEND).
const PNG_1x1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);
const imagePath = join(dshHome, "smoke.png");
await writeFile(imagePath, PNG_1x1);

const captured = { tools: [] };
const registered = [];
const taps = [];
const webServer = {
  register: (route) => { registered.push(route); return () => {}; },
  tapIndex: (transform) => { taps.push(transform); return () => {}; }
};
const ctx = {
  get: (svc) => svc === "webServer" ? webServer : undefined,
  tools: { register: (def) => captured.tools.push(def) },
  systemPrompt: { section: () => {} },
  effect: (fn) => { fn(); return () => {}; }
};

plugin.apply(ctx, {});

assert.equal(plugin.name, "read-image");
assert.deepEqual(plugin.inject, ["tools", "systemPrompt", "webServer"]);
assert.equal(captured.tools.length, 1);
assert.equal(captured.tools[0].name, "read_image_vision");
assert.equal(registered.length, 2, "config-window script + api routes");
assert.deepEqual(registered.map((r) => r.path).sort(), [API_PATH, SCRIPT_PATH]);
assert.equal(taps.length, 1, "index tap registered");

// index injection
const injected = taps[0]("<html><body><div id=root></div></body></html>");
assert.ok(injected.includes(`<script src="${SCRIPT_PATH}" defer></script>`), "script tag injected");
assert.ok(injected.indexOf(SCRIPT_PATH) < injected.indexOf("</body>"), "before </body>");

// window script content
const script = windowScript("glm-4v-flash");
assert.ok(script.includes("ric-btn"), "button id");
assert.ok(script.includes(API_PATH), "api path");
assert.ok(script.includes("glm-4v-flash"), "model literal");

// --- routes --------------------------------------------------------------
const scriptRoute = registered.find((r) => r.path === SCRIPT_PATH);
let scriptStatus = 0, scriptBody = "";
await scriptRoute.handler({ method: "GET" }, { writeHead: (s) => { scriptStatus = s; }, end: (b) => { scriptBody = b; } });
assert.equal(scriptStatus, 200);
assert.ok(scriptBody.includes("ric-win"));

const apiRoute = registered.find((r) => r.path === API_PATH);
function jsonReq(body) {
  const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
  const chunks = payload === undefined ? [] : [payload];
  let i = 0;
  return {
    method: body === undefined ? "GET" : "POST",
    socket: { remoteAddress: "127.0.0.1" },
    [Symbol.asyncIterator]() {
      return { next: async () => i < chunks.length ? { value: chunks[i++], done: false } : { value: undefined, done: true } };
    }
  };
}
function jsonRes() {
  const out = {};
  out.writeHead = (s, h) => { out.status = s; out.headers = h; };
  out.end = (b) => { out.body = JSON.parse(b); };
  return out;
}

// GET status with env key
process.env.VISION_API_KEY = "env-key-1";
let res = jsonRes();
await apiRoute.handler(jsonReq(), res);
assert.equal(res.status, 200);
assert.equal(res.body.ok, true);
assert.equal(res.body.configured, true);
assert.ok(res.body.source.includes("VISION_API_KEY"), `source: ${res.body.source}`);
assert.equal(res.body.model, "glm-4v-flash");

// POST save -> file written, source switches to file
res = jsonRes();
await apiRoute.handler(jsonReq({ apiKey: "file-key-2" }), res);
assert.equal(res.status, 200);
assert.equal(res.body.source, "本地密钥文件");
assert.equal(await readFile(join(dshHome, "read-image.key"), "utf8"), "file-key-2");
assert.equal((await import("node:fs")).statSync(join(dshHome, "read-image.key")).mode & 0o777, 0o600, "key file 0600");

// POST clear -> file gone, source back to env
res = jsonRes();
await apiRoute.handler(jsonReq({ apiKey: "" }), res);
assert.equal(res.status, 200);
assert.ok(res.body.source.includes("VISION_API_KEY"), `source after clear: ${res.body.source}`);
await assert.rejects(readFile(join(dshHome, "read-image.key")));

// non-loopback POST refused
res = jsonRes();
await apiRoute.handler({ method: "POST", socket: { remoteAddress: "192.168.1.5" }, [Symbol.asyncIterator]: async function* () {} }, res);
assert.equal(res.status, 403);

// --- tool key priority: file > env -----------------------------------------
process.env.VISION_API_KEY = "env-key-1";
await writeFile(join(dshHome, "read-image.key"), "file-key-2", { mode: 0o600 });
const seenBodies = [];
globalThis.fetch = async (url, options) => {
  seenBodies.push(JSON.parse(options.body));
  return {
    ok: true, status: 200, statusText: "OK",
    async text() { return ""; },
    async json() { return { choices: [{ message: { content: "红色" } }] }; }
  };
};
const exec = { signal: new AbortController().signal, agent: { session: { header: { cwd: dshHome } } } };
const result = await captured.tools[0].execute({ file_path: imagePath, question: "什么颜色？" }, exec);
assert.ok(result.content.includes("红色"));
assert.equal(seenBodies[0].messages[0].content[1].image_url.url.slice(0, 22), "data:image/png;base64,");
assert.equal(seenBodies[0].max_tokens, 1024, "max_tokens default 1024");

// fetch was stubbed globally; check Authorization via a captured header instead
globalThis.fetch = async (url, options) => {
  seenBodies[1] = options.headers.Authorization;
  return { ok: true, status: 200, statusText: "OK", async text() { return ""; }, async json() { return { choices: [{ message: { content: "x" } }] }; } };
};
await captured.tools[0].execute({ file_path: imagePath }, exec);
assert.equal(seenBodies[1], "Bearer file-key-2", "key file beats env var");

// clear file -> env key used
await rm(join(dshHome, "read-image.key"));
await captured.tools[0].execute({ file_path: imagePath }, exec);
assert.equal(seenBodies[1], "Bearer env-key-1", "env fallback after clear");

// no key anywhere -> helpful error
delete process.env.VISION_API_KEY;
globalThis.fetch = undefined;
await assert.rejects(captured.tools[0].execute({ file_path: imagePath }, exec), /read_image api/);

// --- tool error paths -------------------------------------------------------
process.env.VISION_API_KEY = "env-key-1";
globalThis.fetch = async (url, options) => ({ ok: true, status: 200, statusText: "OK", async text() { return ""; }, async json() { return { choices: [{ message: { content: "x" } }] }; } });
await assert.rejects(captured.tools[0].execute({ file_path: "/tmp/no-such-xyz.png" }, exec), /ENOENT/);
await assert.rejects(captured.tools[0].execute({ file_path: "/tmp/a.txt" }, exec), /only PNG\/JPEG\/WebP\/GIF/);

await rm(dshHome, { recursive: true, force: true });
console.log("SMOKE OK — tool + config window assertions passed");
