import { defineTool } from "@deepseek-ai/dsh-tools";
import { DEFAULT_QUESTIONS, callOmniModel, formatOmniOutput, mediaForPath, readMediaBytes, resolveConfig } from "./core.js";
import { mountConfigWindow } from "./config-window.js";
import { loadRuntimeSettings } from "./runtime-settings.js";

export { Config } from "./core.js";

/** DSH plugin id (the loader's package name remains dsh-read-media-omni). */
const name = "read-media-omni";
const inject = ["tools", "systemPrompt"];
const SUPPORTED = "PNG/JPEG/WebP images, WAV/MP3 audio, and MP4/MOV/WebM video";

/** Build the single omni-modal tool exposed to the main model. */
function mediaTool(ctx, resolved) {
	const toolName = "read_media_omni";
	return defineTool({
		name: toolName,
		description: `Understand one image, audio file, or video by asking the configured omni-modal model (NVIDIA Nemotron 3 Nano Omni by default). Supports ${SUPPORTED}. Local files are base64-encoded; HTTP(S) URLs are passed directly. Especially useful when the main model cannot see video or hear audio. Videos must be under 2 minutes; split longer videos before calling. Media and the configured API key are sent to the configured endpoint.`,
		parameters: {
			file_path: {
				type: "string",
				required: true,
				description: `Local media path (relative to the session cwd) or an HTTP(S) media URL. ${SUPPORTED}. No file:// URLs.`
			},
			question: {
				type: "string",
				description: "Specific question or instruction for Nano Omni, e.g. chronological video events with timestamps, exact OCR, or verbatim audio transcription. Omit for a detailed default analysis."
			}
		},
		output: {
			schema: {
				type: "object",
				additionalProperties: false,
				properties: {
					content: { type: "string", required: true },
					path: { type: "string", required: true },
					model: { type: "string", required: true },
					kind: { type: "string", required: true },
					finishReason: { type: "string", required: true }
				}
			},
			render: (_args, value) => [{ type: "text", text: formatOmniOutput(value) }]
		},
		timeoutMs: resolved.timeoutMs,
		isConcurrencySafe: () => true,
		async execute(args, exec) {
			const source = args.file_path.trim();
			if (source.length === 0) throw new Error(`${toolName}: file_path must be a non-empty string`);
			if (/^[a-z][a-z0-9+.-]*:\/\//i.test(source) && !/^https?:\/\//i.test(source)) {
				throw new Error(`${toolName}: only local paths and HTTP(S) URLs are supported; file:// cannot be accessed by NVIDIA hosted API`);
			}
			const media = mediaForPath(source);
			if (media === undefined) {
				throw new Error(`${toolName}: cannot read "${source}": ${SUPPORTED} are supported`);
			}
			const remote = /^https?:\/\//i.test(source);
			const { dataUrl, displayPath } = remote
				? { dataUrl: source, displayPath: source }
				: await (async () => {
					const { data, displayPath } = await readMediaBytes(ctx, exec, resolved, source, media);
					return { dataUrl: `data:${media.mime};base64,${data.toString("base64")}`, displayPath };
				})();
			const prompt = typeof args.question === "string" && args.question.trim().length > 0
				? args.question.trim()
				: DEFAULT_QUESTIONS[media.kind];
			const requestConfig = { ...resolved };
			const result = await callOmniModel(ctx, requestConfig, prompt, media, dataUrl, exec.signal);
			return {
				content: result.content,
				path: displayPath,
				model: requestConfig.model,
				kind: media.kind,
				finishReason: result.finishReason ?? "unknown"
			};
		},
		presentCall(args) {
			return {
				card: "generic",
				title: `Ask Nano Omni: ${args.file_path}`,
				kind: "read",
				locations: /^https?:\/\//i.test(args.file_path) ? [] : [{ path: args.file_path }]
			};
		}
	});
}

function apply(ctx, config) {
	const resolved = loadRuntimeSettings(resolveConfig(config ?? {}));
	ctx.systemPrompt.section({
		name: "tool:read_media_omni",
		order: 110,
		text: "Use read_media_omni to inspect a local or HTTP(S) image, audio, or video through the configured omni API (NVIDIA Nemotron 3 Nano Omni by default), especially for video and audio that the current route cannot accept. Ask a focused question when possible. Input video must be under 2 minutes; split longer media first."
	});
	ctx.tools.register(mediaTool(ctx, resolved));
	// webServer is optional so the same plugin also works in headless profiles.
	ctx.inject(["webServer"], (child) => {
		const webServer = child.get("webServer");
		if (webServer !== undefined) mountConfigWindow(child, resolved, webServer);
	});
}

export { apply, inject, name };
