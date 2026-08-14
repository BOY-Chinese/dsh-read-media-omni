import { readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, isAbsolute, join, resolve } from "node:path";
import z from "@deepseek-ai/schemastery";

/**
 * Shared core for dsh-read-image: configuration, image reading, and the
 * OpenAI-compatible vision call behind the `read_image_vision` tool.
 * @module dsh-read-image/core
 */

/** Plugin configuration schema (all keys optional; defaults below). */
const Config = z.object({
	/** Full OpenAI-compatible chat/completions URL. */
	endpoint: z.string().default("https://open.bigmodel.cn/api/paas/v4/chat/completions"),
	/** Vision model name sent in the request body. */
	model: z.string().default("glm-4v-flash"),
	/** Explicit API key; when empty, the `apiKeyEnv` environment variable is used. */
	apiKey: z.string().default(""),
	/** Environment variable holding the API key (read at call time). */
	apiKeyEnv: z.string().default("VISION_API_KEY"),
	/** `max_tokens` for the vision response. */
	maxTokens: z.number().min(1).default(1024),
	/** Cooperative tool-call timeout budget (ms). */
	timeoutMs: z.number().min(1).default(120000),
	/** Largest image (bytes) accepted; larger files are refused with a hint. */
	maxImageBytes: z.number().min(1).default(8 * 1024 * 1024)
});

/** Extension → media type map accepted by the vision endpoints. */
const IMAGE_MIME = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif"
};

/** Fallback question when the caller supplies none. */
const DEFAULT_QUESTION = "请仔细观察这张图片，完整描述其内容：画面主体、布局、人物/物体、背景与细节；若图片含文字（标题、正文、代码、表格、按钮、标签等），请逐字逐段完整转录；若是截图、图表或界面，请说明其结构与关键信息。";

/** Validate defaults even when apply() is invoked without Loader normalization. */
function resolveConfig(config) {
	const value = {
		endpoint: config.endpoint ?? "https://open.bigmodel.cn/api/paas/v4/chat/completions",
		model: config.model ?? "glm-4v-flash",
		apiKey: config.apiKey ?? "",
		apiKeyEnv: config.apiKeyEnv ?? "VISION_API_KEY",
		maxTokens: config.maxTokens ?? 1024,
		timeoutMs: config.timeoutMs ?? 120000,
		maxImageBytes: config.maxImageBytes ?? 8 * 1024 * 1024
	};
	for (const key of ["endpoint", "model", "apiKeyEnv"]) {
		if (typeof value[key] !== "string" || value[key].trim().length === 0) {
			throw new TypeError(`read-image: ${key} must be a non-empty string`);
		}
	}
	for (const key of ["maxTokens", "timeoutMs", "maxImageBytes"]) {
		if (!Number.isSafeInteger(value[key]) || value[key] < 1) {
			throw new TypeError(`read-image: ${key} must be a positive integer`);
		}
	}
	return value;
}

/**
 * Resolve the API key, in priority order: explicit `apiKey` config, then the
 * local key file (written by the web floating config window, no restart
 * needed), then the `apiKeyEnv` environment variable.
 */
async function resolveApiKey(config) {
	if (config.apiKey.length > 0) return config.apiKey;
	const fromFile = await readKeyFile();
	if (fromFile !== undefined && fromFile.length > 0) return fromFile;
	const fromEnv = process.env[config.apiKeyEnv];
	if (fromEnv === undefined || fromEnv.length === 0) {
		throw new Error(
			`read_image_vision: no API key configured — open the ⚙️ read_image api floating window (bottom-right of the web GUI) and paste your key, or set the ${config.apiKeyEnv} environment variable (e.g. in $DSH_HOME/.env, then restart dsh)`
		);
	}
	return fromEnv;
}

/** The DSH home directory (config/state root). */
function dshHome() {
	const fromEnv = process.env.DSH_HOME;
	if (fromEnv !== undefined && fromEnv.length > 0) return fromEnv;
	return join(homedir(), ".dsh");
}

/** Absolute path of the plugin's local key file (600 perms, never in chat). */
function keyFilePath() {
	return join(dshHome(), "read-image.key");
}

/** Read the locally saved key, or undefined when absent/unreadable. */
async function readKeyFile() {
	try {
		const content = await readFile(keyFilePath(), "utf8");
		const trimmed = content.trim();
		return trimmed.length > 0 ? trimmed : undefined;
	} catch {
		return undefined;
	}
}

/** Save the key to the local key file (mode 0600). */
async function writeKeyFile(key) {
	await writeFile(keyFilePath(), key.trim(), { mode: 0o600 });
}

/** Remove the local key file (no-op when absent). */
async function clearKeyFile() {
	try {
		await rm(keyFilePath());
	} catch {
		/* already absent */
	}
}

/** Map a model-supplied path to its declared image media type by extension. */
function mimeForPath(filePath) {
	return IMAGE_MIME[extname(filePath).toLowerCase()];
}

/**
 * Read the image bytes, honoring the filesystem backend when mounted (so
 * relative paths resolve against the session cwd and the sandbox policy
 * applies), falling back to plain node:fs otherwise.
 * @param exec - tool execution context; `{ signal, agent? }` is enough, the
 *   panel API passes `{ signal }` only (absolute paths recommended there).
 * @returns the raw bytes plus the display path for messages.
 */
async function readImageBytes(ctx, exec, config, filePath) {
	const fsService = ctx.get("fs");
	if (fsService !== undefined) {
		const cwd = exec.agent?.session?.header?.cwd;
		const target = await fsService.resolve(filePath, {
			...(cwd !== undefined && cwd !== null ? { cwd } : {}),
			signal: exec.signal
		});
		const info = await fsService.stat(target, exec.signal);
		if (info === undefined) {
			throw new Error(`read_image_vision: cannot read "${filePath}": file not found or unreadable`);
		}
		const size = info.size ?? 0;
		if (size > config.maxImageBytes) {
			throw new Error(
				`read_image_vision: "${filePath}" is ${size} bytes, over the ${config.maxImageBytes}-byte limit; downscale or compress the image, or raise the plugin's maxImageBytes config`
			);
		}
		const data = await fsService.readBytes(target, exec.signal, config.maxImageBytes + 1);
		return { data, displayPath: target.displayPath };
	}
	const absolute = isAbsolute(filePath) ? filePath : resolve(filePath);
	const info = await stat(absolute);
	if (info.size > config.maxImageBytes) {
		throw new Error(
			`read_image_vision: "${filePath}" is ${info.size} bytes, over the ${config.maxImageBytes}-byte limit; downscale or compress the image, or raise the plugin's maxImageBytes config`
		);
	}
	return { data: await readFile(absolute), displayPath: filePath };
}

/**
 * Call the configured vision model with the base64 data URL and return its
 * text answer. OpenAI-compatible chat/completions with an image_url content
 * part; works with Zhipu GLM-4V, OpenAI, DashScope compatible mode,
 * SiliconFlow, and other providers.
 */
async function callVisionModel(config, prompt, dataUrl, signal) {
	const apiKey = await resolveApiKey(config);
	const response = await fetch(config.endpoint, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			"Authorization": `Bearer ${apiKey}`
		},
		body: JSON.stringify({
			model: config.model,
			messages: [{
				role: "user",
				content: [
					{ type: "text", text: prompt },
					{ type: "image_url", image_url: { url: dataUrl } }
				]
			}],
			max_tokens: config.maxTokens,
			temperature: 0.3
		}),
		signal: AbortSignal.any([signal, AbortSignal.timeout(config.timeoutMs)])
	});
	if (!response.ok) {
		const body = await response.text().catch(() => "");
		throw new Error(
			`read_image_vision: vision API ${response.status} ${response.statusText}${body.length > 0 ? ` — ${body.slice(0, 400)}` : ""}`
		);
	}
	const data = await response.json();
	const content = data?.choices?.[0]?.message?.content;
	if (content === undefined || content === null || content === "") {
		throw new Error("read_image_vision: vision API returned no text content");
	}
	const text = typeof content === "string"
		? content
		: Array.isArray(content)
			? content.map((part) => (part?.type === "text" ? part.text : "")).join("").trim()
			: String(content);
	if (text.length === 0) throw new Error("read_image_vision: vision API returned empty text content");
	return text;
}

/** Model-facing envelope rendered as the tool result content. */
function formatVisionOutput(value) {
	return `**Vision model (${value.model}) — ${value.path}:**\n\n${value.content}`;
}

export { Config, DEFAULT_QUESTION, IMAGE_MIME, callVisionModel, clearKeyFile, dshHome, formatVisionOutput, keyFilePath, mimeForPath, readImageBytes, readKeyFile, resolveConfig, writeKeyFile };
