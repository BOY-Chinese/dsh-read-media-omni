import { readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, isAbsolute, join, resolve } from "node:path";
import z from "@deepseek-ai/schemastery";
import { credentialRef } from "@deepseek-ai/dsh-credentials";
import { launchEnvironmentOf } from "@deepseek-ai/dsh-launch-environment";

/**
 * Shared core for dsh-read-image: configuration, local media reading, and the
 * NVIDIA Nemotron Nano Omni request behind the multimodal tools.
 * @module dsh-read-image/core
 */

const DEFAULT_ENDPOINT = "https://integrate.api.nvidia.com/v1/chat/completions";
const DEFAULT_MODEL = "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning";
const MIB = 1024 * 1024;

/** Plugin configuration schema (all keys optional; defaults below). */
const Config = z.object({
	/** Full NVIDIA OpenAI-compatible chat/completions URL. */
	endpoint: z.string().default(DEFAULT_ENDPOINT),
	/** Omni model name sent in the request body. */
	model: z.string().default(DEFAULT_MODEL),
	/** Explicit API key; local key file and environment are fallbacks. */
	apiKey: z.string().role("secret").default(""),
	/** DSH credential reference holding the NVIDIA API key (read at call time). */
	apiKeyEnv: z.string().role("credential-ref").default("NVIDIA_API_KEY"),
	/** Maximum output tokens, including reasoning. */
	maxTokens: z.number().min(1).max(65536).default(16384),
	/** Maximum internal reasoning tokens; -1 disables budget enforcement. */
	reasoningBudget: z.number().min(-1).max(32768).default(8192),
	/** Enable Nano Omni thinking mode. */
	enableThinking: z.boolean().default(true),
	/** Use the audio track embedded in a video as well as its frames. */
	useAudioInVideo: z.boolean().default(true),
	/** Cooperative total tool-call timeout budget (ms), including 202 polling. */
	timeoutMs: z.number().min(1).default(600000),
	/** Delay between NVIDIA asynchronous result polls (ms). */
	pollIntervalMs: z.number().min(100).default(2000),
	/** Per-modality local file limits. Base64 adds about 33% on the wire. */
	maxImageBytes: z.number().min(1).default(8 * MIB),
	maxAudioBytes: z.number().min(1).default(64 * MIB),
	maxVideoBytes: z.number().min(1).default(200 * MIB)
});

/** Extensions accepted by Nano Omni, grouped by modality. */
const MEDIA_MIME = {
	".png": { kind: "image", mime: "image/png" },
	".jpg": { kind: "image", mime: "image/jpeg" },
	".jpeg": { kind: "image", mime: "image/jpeg" },
	".webp": { kind: "image", mime: "image/webp" },
	".wav": { kind: "audio", mime: "audio/wav", format: "wav" },
	".mp3": { kind: "audio", mime: "audio/mpeg", format: "mp3" },
	".mp4": { kind: "video", mime: "video/mp4" },
	".mov": { kind: "video", mime: "video/quicktime" },
	".webm": { kind: "video", mime: "video/webm" }
};

const IMAGE_MIME = Object.fromEntries(
	Object.entries(MEDIA_MIME).filter(([, value]) => value.kind === "image").map(([key, value]) => [key, value.mime])
);

const DEFAULT_QUESTIONS = {
	image: "Observe this image carefully. Describe the subjects, layout, actions, background, and important details. Transcribe all legible text exactly. For screenshots, documents, charts, or GUIs, explain their structure and key information. Do not invent details you cannot see.",
	audio: "Listen to this audio carefully. Transcribe speech verbatim in its original language, with timestamps when possible; translate only if the user asks. Summarize the speakers' intent and meaningful non-speech sounds. Clearly mark uncertain or inaudible passages; do not guess.",
	video: "Analyze this video's visual frames and audio track together. Describe events in chronological order with timestamps, including people, objects, actions, scene changes, visible text, speech, and important sounds. Answer precisely and do not invent details. State any interval that is unclear."
};

/** Backwards-compatible image default export. */
const DEFAULT_QUESTION = DEFAULT_QUESTIONS.image;

/** Validate defaults even when apply() is invoked without Loader normalization. */
function resolveConfig(config) {
	const value = {
		endpoint: config.endpoint ?? DEFAULT_ENDPOINT,
		model: config.model ?? DEFAULT_MODEL,
		apiKey: config.apiKey ?? "",
		apiKeyEnv: config.apiKeyEnv ?? "NVIDIA_API_KEY",
		maxTokens: config.maxTokens ?? 16384,
		reasoningBudget: config.reasoningBudget ?? 8192,
		enableThinking: config.enableThinking ?? true,
		useAudioInVideo: config.useAudioInVideo ?? true,
		timeoutMs: config.timeoutMs ?? 600000,
		pollIntervalMs: config.pollIntervalMs ?? 2000,
		maxImageBytes: config.maxImageBytes ?? 8 * MIB,
		maxAudioBytes: config.maxAudioBytes ?? 64 * MIB,
		maxVideoBytes: config.maxVideoBytes ?? 200 * MIB
	};
	for (const key of ["endpoint", "model", "apiKeyEnv"]) {
		if (typeof value[key] !== "string" || value[key].trim().length === 0) {
			throw new TypeError(`read-image: ${key} must be a non-empty string`);
		}
	}
	let endpoint;
	try {
		endpoint = new URL(value.endpoint);
	} catch {
		throw new TypeError("read-image: endpoint must be a valid URL");
	}
	if (endpoint.protocol !== "https:" && endpoint.protocol !== "http:") {
		throw new TypeError("read-image: endpoint must use HTTP(S)");
	}
	for (const key of ["maxTokens", "timeoutMs", "maxImageBytes", "maxAudioBytes", "maxVideoBytes"]) {
		if (!Number.isSafeInteger(value[key]) || value[key] < 1) {
			throw new TypeError(`read-image: ${key} must be a positive integer`);
		}
	}
	if (!Number.isSafeInteger(value.maxTokens) || value.maxTokens > 65536) {
		throw new TypeError("read-image: maxTokens must be between 1 and 65536");
	}
	if (!Number.isSafeInteger(value.reasoningBudget) || value.reasoningBudget < -1 || value.reasoningBudget > 32768) {
		throw new TypeError("read-image: reasoningBudget must be between -1 and 32768");
	}
	if (!Number.isSafeInteger(value.pollIntervalMs) || value.pollIntervalMs < 100) {
		throw new TypeError("read-image: pollIntervalMs must be an integer of at least 100");
	}
	for (const key of ["enableThinking", "useAudioInVideo"]) {
		if (typeof value[key] !== "boolean") throw new TypeError(`read-image: ${key} must be boolean`);
	}
	return value;
}

/**
 * Resolve a key without ever exposing its value to configuration UIs.
 * DSH's credential service includes the web Models page store and its
 * launch-environment fallbacks, so an existing NVIDIA provider key is reused.
 */
async function findApiKey(ctx, config) {
	if (config.apiKey.length > 0) return { value: config.apiKey, source: "插件配置 apiKey" };
	const fromFile = await readKeyFile();
	if (fromFile !== undefined && fromFile.length > 0) return { value: fromFile, source: "本地密钥文件" };
	const ref = credentialRef(config.apiKeyEnv);
	const credentials = ctx?.get?.("credentials");
	const stored = credentials !== undefined ? await credentials.resolve(ref) : undefined;
	if (stored?.value !== undefined && stored.value.length > 0) {
		return { value: stored.value, source: `DSH 凭据 ${config.apiKeyEnv}` };
	}
	const ambient = launchEnvironmentOf(ctx ?? { get: () => undefined }).get(ref)?.value;
	if (ambient !== undefined && ambient.length > 0) return { value: ambient, source: `环境变量 ${config.apiKeyEnv}` };
	return undefined;
}

async function resolveApiKey(ctx, config) {
	const found = await findApiKey(ctx, config);
	if (found !== undefined) return found.value;
	throw new Error(
		`read_media_omni: no NVIDIA API key configured — reuse the DSH ${config.apiKeyEnv} credential from the Models page, open the ⚙️ nano-omni api floating window, or export ${config.apiKeyEnv}`
	);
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

/** Identify a supported medium from a local path or an HTTP(S) URL. */
function mediaForPath(filePath) {
	let pathname = filePath;
	if (/^https?:\/\//i.test(filePath)) pathname = new URL(filePath).pathname;
	return MEDIA_MIME[extname(pathname).toLowerCase()];
}

/** Backwards-compatible image MIME lookup. */
function mimeForPath(filePath) {
	return IMAGE_MIME[extname(filePath).toLowerCase()];
}

function byteLimit(config, kind) {
	return kind === "image" ? config.maxImageBytes : kind === "audio" ? config.maxAudioBytes : config.maxVideoBytes;
}

/** Read local media through DSH's filesystem capability when available. */
async function readMediaBytes(ctx, exec, config, filePath, media) {
	const limit = byteLimit(config, media.kind);
	const checkSize = (size) => {
		if (size > limit) {
			throw new Error(
				`read_media_omni: "${filePath}" is ${size} bytes, over the ${limit}-byte ${media.kind} limit; compress or trim it, use an HTTPS URL, or raise the plugin limit`
			);
		}
	};
	const fsService = ctx.get("fs");
	if (fsService !== undefined) {
		const cwd = exec.agent?.session?.header?.cwd;
		const target = await fsService.resolve(filePath, {
			...(cwd !== undefined && cwd !== null ? { cwd } : {}),
			signal: exec.signal
		});
		const info = await fsService.stat(target, exec.signal);
		if (info === undefined) throw new Error(`read_media_omni: cannot read "${filePath}": file not found or unreadable`);
		if (info.type !== undefined && info.type !== "file") throw new Error(`read_media_omni: cannot read "${filePath}": not a regular file`);
		checkSize(info.size ?? 0);
		const data = await fsService.readBytes(target, exec.signal, limit + 1);
		checkSize(data.length);
		return { data, displayPath: target.displayPath };
	}
	const absolute = isAbsolute(filePath) ? filePath : resolve(filePath);
	let info;
	try {
		info = await stat(absolute);
		if (!info.isFile()) throw new Error("not a regular file");
	} catch (error) {
		throw new Error(`read_media_omni: cannot read "${filePath}": ${error instanceof Error ? error.message : String(error)}`);
	}
	checkSize(info.size);
	const data = await readFile(absolute);
	checkSize(data.length);
	return { data, displayPath: absolute };
}

async function readImageBytes(ctx, exec, config, filePath) {
	return await readMediaBytes(ctx, exec, config, filePath, { kind: "image", mime: mimeForPath(filePath) });
}

/** Construct the exact NVIDIA content part for one medium. */
function mediaContentPart(media, url) {
	if (media.kind === "image") return { type: "image_url", image_url: { url } };
	if (media.kind === "audio") return { type: "audio_url", audio_url: { url } };
	return { type: "video_url", video_url: { url } };
}

function responseHeader(response, name) {
	if (response.headers?.get !== undefined) return response.headers.get(name);
	const key = Object.keys(response.headers ?? {}).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
	return key === undefined ? undefined : response.headers[key];
}

async function apiError(response) {
	const body = await response.text().catch(() => "");
	return new Error(`read_media_omni: NVIDIA API ${response.status} ${response.statusText}${body.length > 0 ? ` — ${body.slice(0, 1000)}` : ""}`);
}

function delay(ms, signal) {
	return new Promise((resolveDelay, reject) => {
		if (signal?.aborted) {
			reject(signal.reason ?? new Error("aborted"));
			return;
		}
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal.reason ?? new Error("aborted"));
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolveDelay();
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

/** Call Nano Omni, following NVIDIA's asynchronous 202 status protocol. */
async function callOmniModel(ctx, config, prompt, media, dataUrl, signal) {
	const apiKey = await resolveApiKey(ctx, config);
	const headers = {
		"Content-Type": "application/json",
		"Accept": "application/json",
		"Authorization": `Bearer ${apiKey}`
	};
	const body = {
		model: config.model,
		messages: [{
			role: "user",
			content: [{ type: "text", text: prompt }, mediaContentPart(media, dataUrl)]
		}],
		max_tokens: config.maxTokens,
		temperature: config.enableThinking ? 0.6 : 0.2,
		top_p: 0.95,
		stream: false,
		chat_template_kwargs: {
			enable_thinking: config.enableThinking,
			...media.kind === "video" ? { use_audio_in_video: config.useAudioInVideo } : {}
		},
		...config.enableThinking ? { reasoning_budget: config.reasoningBudget } : {}
	};
	const totalSignal = AbortSignal.any([signal, AbortSignal.timeout(config.timeoutMs)].filter((item) => item !== undefined));
	let response = await fetch(config.endpoint, { method: "POST", headers, body: JSON.stringify(body), signal: totalSignal });
	let polls = 0;
	while (response.status === 202) {
		const requestId = responseHeader(response, "NVCF-REQID");
		if (requestId === undefined || requestId === null || requestId.length === 0) {
			throw new Error("read_media_omni: NVIDIA API returned 202 without the NVCF-REQID header");
		}
		if (!/^[0-9a-f-]{1,36}$/i.test(requestId)) throw new Error("read_media_omni: NVIDIA API returned an invalid asynchronous request id");
		polls += 1;
		await delay(config.pollIntervalMs, totalSignal);
		const statusUrl = new URL(`../status/${encodeURIComponent(requestId)}`, config.endpoint);
		response = await fetch(statusUrl, { method: "GET", headers: { Accept: "application/json", Authorization: `Bearer ${apiKey}` }, signal: totalSignal });
	}
	if (!response.ok) throw await apiError(response);
	const data = await response.json();
	const choice = data?.choices?.[0];
	const content = choice?.message?.content;
	if (content === undefined || content === null || content === "") throw new Error("read_media_omni: NVIDIA API returned no text content");
	const rawText = typeof content === "string"
		? content
		: Array.isArray(content)
			? content.map((part) => (part?.type === "text" ? part.text : "")).join("")
			: String(content);
	// Hosted/self-hosted deployments differ: some put CoT in content, others
	// separate it. Never burden the calling model with a visible think block.
	const text = rawText.replace(/^\s*<think>[\s\S]*?<\/think>\s*/i, "").trim();
	if (text.length === 0) throw new Error("read_media_omni: NVIDIA API returned only reasoning or empty text; retry with a larger maxTokens/reasoningBudget");
	return { content: text, finishReason: choice?.finish_reason ?? null, usage: data?.usage, polls };
}

function formatOmniOutput(value) {
	const truncation = value.finishReason === "length" ? "\n\n[Warning: Nano Omni reached max_tokens; this answer may be incomplete. Retry with a larger maxTokens.]" : "";
	return `**NVIDIA Nano Omni (${value.model}) — ${value.kind}: ${value.path}:**\n\n${value.content}${truncation}`;
}

function formatVisionOutput(value) {
	return formatOmniOutput({ ...value, kind: value.kind ?? "image" });
}

export { Config, DEFAULT_ENDPOINT, DEFAULT_MODEL, DEFAULT_QUESTION, DEFAULT_QUESTIONS, IMAGE_MIME, MEDIA_MIME, callOmniModel, clearKeyFile, dshHome, findApiKey, formatOmniOutput, formatVisionOutput, keyFilePath, mediaContentPart, mediaForPath, mimeForPath, readImageBytes, readKeyFile, readMediaBytes, resolveApiKey, resolveConfig, writeKeyFile };
