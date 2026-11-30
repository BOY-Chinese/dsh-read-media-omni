import { clearKeyFile, findApiKey, writeKeyFile } from "./core.js";
import { validateConnection, writeRuntimeSettings } from "./runtime-settings.js";

/**
 * The floating config window half of dsh-read-media-omni: a small draggable
 * window injected into the web GUI (via a webserver index tap) that lets the
 * user paste their vision API key themselves — the key never goes through
 * the chat/model. The key is stored in a local file read at call time, so no
 * restart is needed after saving.
 * @module dsh-read-media-omni/config-window
 */

const SCRIPT_PATH = "/read-media-omni-config/window.js";
const API_PATH = "/read-media-omni-config/api";

/** Current key status for the window; never returns the key value itself. */
async function keyStatus(ctx, config) {
	const found = await findApiKey(ctx, config);
	return found === undefined
		? { configured: false, source: "未配置" }
		: { configured: true, source: found.source };
}

/** JSON response helper for node:http. */
function sendJson(res, status, payload) {
	const body = JSON.stringify(payload);
	res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
	res.end(body);
}

/** True when the request socket is loopback (absent socket counts as local). */
function isLoopback(req) {
	const address = req.socket?.remoteAddress;
	if (address === undefined) return true;
	return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}

/** Read a request body up to a byte cap. */
async function readRequestBody(req, cap) {
	let size = 0;
	const chunks = [];
	for await (const chunk of req) {
		size += chunk.length;
		if (size > cap) throw new Error(`request body over ${cap} bytes`);
		chunks.push(chunk);
	}
	return Buffer.concat(chunks).toString("utf8");
}

/**
 * The floating-window script, served as a real JS file (template literals
 * free). Adds a bottom-right button that opens a draggable window with an
 * API-key input, save and clear actions, and a live status line.
 */
function windowScript() {
	return `(function () {
  'use strict';
  if (window.__readMediaOmniConfigLoaded) return;
  window.__readMediaOmniConfigLoaded = true;
  var API = ${JSON.stringify(API_PATH)};
  var STYLE_ID = 'read-media-omni-config-style';
  if (!document.getElementById(STYLE_ID)) {
    var style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = [
      '#rmoc-btn{position:fixed;right:18px;bottom:18px;z-index:2147483000;padding:8px 14px;border-radius:999px;border:1px solid rgba(255,255,255,.18);background:#1f2a44;color:#e8ecf4;font:600 13px system-ui;cursor:pointer;box-shadow:0 4px 14px rgba(0,0,0,.4)}',
      '#rmoc-btn:hover{background:#27334f}',
      '#rmoc-win{position:fixed;right:18px;bottom:64px;z-index:2147483001;width:460px;max-width:calc(100vw - 36px);max-height:calc(100vh - 84px);overflow-y:auto;background:#171c26;border:1px solid #2b3242;border-radius:12px;box-shadow:0 12px 40px rgba(0,0,0,.55);color:#e6eaf2;font:13px/1.6 system-ui,sans-serif;display:none}',
      '#rmoc-win.open{display:block}',
      '#rmoc-head{padding:10px 14px;cursor:move;display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid #262d3b;user-select:none}',
      '#rmoc-title{font-weight:600;font-size:13px}',
      '#rmoc-close{border:none;background:none;color:#8b93a7;font-size:16px;cursor:pointer;padding:0 4px}',
      '#rmoc-close:hover{color:#e6eaf2}',
      '#rmoc-body{padding:12px 14px}',
      '.rmoc-label{display:block;color:#aab3c5;margin:10px 0 5px}',
      '#rmoc-row{display:flex;gap:8px;margin:0}',
      '.rmoc-field{width:100%;min-width:0;box-sizing:border-box;background:#10141d;border:1px solid #2a3140;border-radius:8px;color:#e6eaf2;padding:8px 10px;font:inherit;outline:none}',
      '.rmoc-field:focus{border-color:#4d6bfe}',
      '#rmoc-toggle{flex:0 0 auto;border:1px solid #2f3850;background:#232a3a;color:#c6cddc;border-radius:8px;padding:0 10px;cursor:pointer}',
      '#rmoc-status{font-size:12px;color:#8b93a7;margin:10px 0;min-height:18px}',
      '#rmoc-status.ok{color:#4ade80}',
      '#rmoc-status.err{color:#ff8f9e}',
      '#rmoc-actions{display:flex;gap:8px;margin-top:10px}',
      '#rmoc-save{flex:1;border:none;border-radius:8px;padding:8px;background:linear-gradient(135deg,#3b5bdb,#4d6bfe);color:#fff;font-weight:600;cursor:pointer}',
      '#rmoc-save:disabled{opacity:.45;cursor:not-allowed}',
      '#rmoc-clear{border:1px solid #4a2530;background:#2a1a20;color:#ff8f9e;border-radius:8px;padding:8px 12px;cursor:pointer}',
      '#rmoc-hint{font-size:11px;color:#7d879b;margin-top:10px}'
    ].join('\\n');
    document.head.appendChild(style);
  }
  var btn = document.createElement('button');
  btn.id = 'rmoc-btn';
  btn.textContent = '⚙️ omni api';
  btn.title = 'omni api 配置';
  document.body.appendChild(btn);

  var win = document.createElement('div');
  win.id = 'rmoc-win';
  win.innerHTML =
    '<div id="rmoc-head"><span id="rmoc-title">⚙️ omni api 配置</span><button id="rmoc-close" title="关闭">✕</button></div>' +
    '<div id="rmoc-body">' +
      '<label class="rmoc-label" for="rmoc-endpoint">请求 API 地址</label>' +
      '<input id="rmoc-endpoint" class="rmoc-field" type="text" placeholder="https://integrate.api.nvidia.com/v1/chat/completions" autocomplete="off" spellcheck="false"/>' +
      '<label class="rmoc-label" for="rmoc-input">API Key（留空则沿用当前凭据）</label>' +
      '<div id="rmoc-row"><input id="rmoc-input" class="rmoc-field" type="password" placeholder="输入新 API Key…" autocomplete="off"/><button id="rmoc-toggle" type="button" title="显示或隐藏 Key">👁</button></div>' +
      '<label class="rmoc-label" for="rmoc-model">请求模型名称</label>' +
      '<input id="rmoc-model" class="rmoc-field" type="text" placeholder="nvidia/nemotron-3-nano-omni-30b-a3b-reasoning" autocomplete="off" spellcheck="false"/>' +
      '<div id="rmoc-status"></div>' +
      '<div id="rmoc-actions"><button id="rmoc-save">保存</button><button id="rmoc-clear">清除 Key</button></div>' +
      '<div id="rmoc-hint">保存后立即生效。媒体与 Key 会发送到所填 API 地址，请确认服务可信。</div>' +
    '</div>';
  document.body.appendChild(win);

  var endpointInput = win.querySelector('#rmoc-endpoint');
  var modelInput = win.querySelector('#rmoc-model');
  var input = win.querySelector('#rmoc-input');
  var status = win.querySelector('#rmoc-status');
  var saveBtn = win.querySelector('#rmoc-save');
  var clearBtn = win.querySelector('#rmoc-clear');

  var head = win.querySelector('#rmoc-head');
  var dragging = null;
  head.addEventListener('mousedown', function (e) {
    dragging = { x: e.clientX - win.offsetLeft, y: e.clientY - win.offsetTop };
    e.preventDefault();
  });
  document.addEventListener('mousemove', function (e) {
    if (!dragging) return;
    win.style.left = (e.clientX - dragging.x) + 'px';
    win.style.top = (e.clientY - dragging.y) + 'px';
    win.style.right = 'auto';
    win.style.bottom = 'auto';
  });
  document.addEventListener('mouseup', function () { dragging = null; });

  function toggle() { win.classList.toggle('open'); if (win.classList.contains('open')) refresh(); }
  btn.onclick = toggle;
  win.querySelector('#rmoc-close').onclick = function () { win.classList.remove('open'); };
  win.querySelector('#rmoc-toggle').onclick = function () {
    input.type = input.type === 'password' ? 'text' : 'password';
  };

  function setStatus(text, cls) {
    status.textContent = text;
    status.className = cls || '';
  }

  function refresh() {
    fetch(API).then(function (r) { return r.json(); }).then(function (j) {
      if (j.ok) {
        endpointInput.value = typeof j.endpoint === 'string' ? j.endpoint : '';
        modelInput.value = typeof j.model === 'string' ? j.model : '';
        setStatus(j.configured ? '已配置（' + j.source + '）' : '未配置', j.configured ? 'ok' : '');
        saveBtn.disabled = false;
      } else {
        setStatus(j.error || '状态获取失败', 'err');
      }
    }).catch(function () { setStatus('状态获取失败', 'err'); });
  }

  saveBtn.onclick = function () {
    var key = input.value.trim();
    var endpoint = endpointInput.value.trim();
    var model = modelInput.value.trim();
    if (!endpoint) { setStatus('请输入请求 API 地址', 'err'); return; }
    if (!model) { setStatus('请输入请求模型名称', 'err'); return; }
    var payload = { endpoint: endpoint, model: model };
    if (key) payload.apiKey = key;
    saveBtn.disabled = true;
    setStatus('保存中…');
    fetch(API, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        if (j.ok) { setStatus('已保存，立即生效', 'ok'); input.value = ''; refresh(); }
        else { setStatus(j.error || '保存失败', 'err'); saveBtn.disabled = false; }
      })
      .catch(function () { setStatus('保存失败', 'err'); saveBtn.disabled = false; });
  };

  clearBtn.onclick = function () {
    setStatus('清除中…');
    fetch(API, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ apiKey: '' }) })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        if (j.ok) { setStatus('已清除', 'ok'); refresh(); }
        else { setStatus(j.error || '清除失败', 'err'); }
      })
      .catch(function () { setStatus('清除失败', 'err'); });
  };
})();
`;
}

/** The index tap: inject the floating-window script loader into index.html. */
function injectWindowLoader(html) {
	const tag = `<script src="${SCRIPT_PATH}" defer></script>`;
	const index = html.lastIndexOf("</body>");
	if (index === -1) return html + tag;
	return `${html.slice(0, index)}${tag}${html.slice(index)}`;
}

/**
 * Mount the config window routes and the index injection.
 * @param ctx - plugin context.
 * @param config - resolved plugin config.
 * @param webServer - the mounted webServer service.
 */
function mountConfigWindow(ctx, config, webServer) {
	const script = windowScript();

	// The floating-window script.
	ctx.effect(() => webServer.register({
		kind: "exact",
		path: SCRIPT_PATH,
		handler: (req, res) => {
			if (req.method !== "GET" && req.method !== "HEAD") {
				res.writeHead(405, { "content-type": "text/plain; charset=utf-8" });
				res.end("method not allowed");
				return;
			}
			res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache" });
			res.end(script);
		}
	}));

	// The status/save/clear JSON API. The key value never leaves the host.
	ctx.effect(() => webServer.register({
		kind: "exact",
		path: API_PATH,
		handler: async (req, res) => {
			if (req.method === "GET") {
				sendJson(res, 200, { ok: true, ...await keyStatus(ctx, config), endpoint: config.endpoint, model: config.model });
				return;
			}
			if (req.method !== "POST") {
				res.writeHead(405, { "content-type": "text/plain; charset=utf-8" });
				res.end("method not allowed");
				return;
			}
			if (!isLoopback(req)) {
				sendJson(res, 403, { ok: false, error: "仅允许本机访问" });
				return;
			}
			// Loopback alone does not stop a malicious website from making the
			// user's browser POST to 127.0.0.1. Require JSON and a local Origin.
			const contentType = req.headers?.["content-type"] ?? "";
			if (!contentType.toLowerCase().startsWith("application/json")) {
				sendJson(res, 415, { ok: false, error: "仅接受 application/json" });
				return;
			}
			const origin = req.headers?.origin;
			if (origin !== undefined) {
				let originHost = "";
				try { originHost = new URL(origin).hostname; } catch { /* rejected below */ }
				if (!["127.0.0.1", "localhost", "::1"].includes(originHost)) {
					sendJson(res, 403, { ok: false, error: "拒绝跨站来源" });
					return;
				}
			}
			let payload;
			try {
				const text = await readRequestBody(req, 8192);
				payload = JSON.parse(text);
			} catch (error) {
				sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) });
				return;
			}
			try {
				if (payload?.endpoint !== undefined || payload?.model !== undefined) {
					const connection = validateConnection(payload.endpoint ?? config.endpoint, payload.model ?? config.model);
					await writeRuntimeSettings(connection.endpoint, connection.model);
					// `config` is shared with the tool closure, so the next call uses
					// these values immediately without rebuilding the plugin.
					config.endpoint = connection.endpoint;
					config.model = connection.model;
				}
				if (Object.hasOwn(payload ?? {}, "apiKey")) {
					if (typeof payload.apiKey !== "string") throw new TypeError("apiKey 必须是字符串");
					const key = payload.apiKey.trim();
					if (key.length > 0) await writeKeyFile(key);
					else await clearKeyFile();
				}
				sendJson(res, 200, { ok: true, ...await keyStatus(ctx, config), endpoint: config.endpoint, model: config.model });
			} catch (error) {
				sendJson(res, error instanceof TypeError ? 400 : 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
			}
		}
	}));

	// Floating button + window on the SPA index page.
	ctx.effect(() => webServer.tapIndex((html) => injectWindowLoader(html)));
}

export { API_PATH, SCRIPT_PATH, injectWindowLoader, keyStatus, mountConfigWindow, windowScript };
