import { readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { dshHome } from "./core.js";

/** Non-secret connection overrides shared by the tool and its local config UI. */
function settingsFilePath() {
	return join(dshHome(), "read-media-omni.settings.json");
}

/** Validate and normalize a user-supplied OpenAI-compatible omni endpoint/model. */
function validateConnection(endpoint, model) {
	if (typeof endpoint !== "string" || endpoint.trim().length === 0) throw new TypeError("请求 API 地址不能为空");
	if (typeof model !== "string" || model.trim().length === 0) throw new TypeError("请求模型名称不能为空");
	const normalizedEndpoint = endpoint.trim();
	let url;
	try {
		url = new URL(normalizedEndpoint);
	} catch {
		throw new TypeError("请求 API 地址必须是有效 URL");
	}
	if (url.protocol !== "https:" && url.protocol !== "http:") throw new TypeError("请求 API 地址只支持 HTTP(S)");
	if (url.username.length > 0 || url.password.length > 0) throw new TypeError("请勿在 API 地址中写入用户名或密码；请使用 API Key 字段");
	return { endpoint: normalizedEndpoint, model: model.trim() };
}

/** Apply persisted overrides at plugin startup without delaying Cordis apply(). */
function loadRuntimeSettings(config) {
	try {
		const saved = JSON.parse(readFileSync(settingsFilePath(), "utf8"));
		const connection = validateConnection(saved.endpoint, saved.model);
		config.endpoint = connection.endpoint;
		config.model = connection.model;
	} catch {
		// Missing, unreadable, or invalid overrides leave the YAML/defaults intact.
	}
	return config;
}

/** Persist only endpoint/model, atomically; API keys stay in the separate key file. */
async function writeRuntimeSettings(endpoint, model) {
	const connection = validateConnection(endpoint, model);
	await mkdir(dshHome(), { recursive: true });
	const target = settingsFilePath();
	const temporary = `${target}.${process.pid}.${Date.now()}.tmp`;
	await writeFile(temporary, `${JSON.stringify(connection, null, 2)}\n`, { mode: 0o600 });
	await rename(temporary, target);
	return connection;
}

export { loadRuntimeSettings, settingsFilePath, validateConnection, writeRuntimeSettings };
