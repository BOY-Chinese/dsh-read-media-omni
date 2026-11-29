import { defineTool } from "@deepseek-ai/dsh-tools";
import { DEFAULT_QUESTIONS, callOmniModel, formatOmniOutput, mediaForPath, readMediaBytes, resolveConfig } from "./core.js";
import { mountConfigWindow } from "./config-window.js";

export { Config } from "./core.js";

/** DSH plugin id (the loader's package name remains dsh-read-image). */
const name = "read-image";
const inject = ["tools", "systemPrompt"];
const SUPPORTED = "PNG/JPEG/WebP images, WAV/MP3 audio, and MP4/MOV/WebM video";

/** Build the primary omni tool or the backwards-compatible image-only alias. */
function mediaTool(ctx, resolved, toolName, imageOnly) {
	return defineTool({
		name: toolName,
		description: imageOnly
			? "Compatibility alias: ask NVIDIA Nemotron 3 Nano Omni about a local image or HTTP(S) image URL and return its text answer. Prefer read_media_omni for new calls."
			: `Understand one image, audio file, or video by asking NVIDIA Nemotron 3 Nano Omni. Supports ${SUPPORTED}. Local files are base64-encoded; HTTP(S) URLs are passed directly. Especially useful when the main model cannot see video or hear audio. Videos must be under 2 minutes; split longer videos before calling. The media is sent to NVIDIA.`,
		parameters: {
			file_path: {
				type: "string",
				required: true,
				description: imageOnly
					? "Local PNG/JPEG/WebP image path (relative to the session cwd) or an HTTP(S) image URL."
					: `Local media path (relative to the session cwd) or an HTTP(S) media URL. ${SUPPORTED}. No file:// URLs.`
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
			if (media === undefined || (imageOnly && media.kind !== "image")) {
				throw new Error(`${toolName}: cannot read "${source}": ${imageOnly ? "only PNG/JPEG/WebP images" : SUPPORTED} are supported`);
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
			const result = await callOmniModel(ctx, resolved, prompt, media, dataUrl, exec.signal);
			return {
				content: result.content,
				path: displayPath,
				model: resolved.model,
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
	const resolved = resolveConfig(config ?? {});
	ctx.systemPrompt.section({
		name: "tool:read_media_omni",
		order: 110,
		text: "Use read_media_omni to inspect a local or HTTP(S) image, audio, or video through NVIDIA Nemotron 3 Nano Omni, especially for video and audio that the current route cannot accept. Ask a focused question when possible. Input video must be under 2 minutes; split longer media first. read_image_vision is only a legacy image alias."
	});
	ctx.tools.register(mediaTool(ctx, resolved, "read_media_omni", false));
	ctx.tools.register(mediaTool(ctx, resolved, "read_image_vision", true));
	// webServer is optional so the same plugin also works in headless profiles.
	ctx.inject(["webServer"], (child) => {
		const webServer = child.get("webServer");
		if (webServer !== undefined) mountConfigWindow(child, resolved, webServer);
	});
}

export { apply, inject, name };
