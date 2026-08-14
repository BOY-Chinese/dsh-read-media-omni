import { defineTool } from "@deepseek-ai/dsh-tools";
import { DEFAULT_QUESTION, callVisionModel, formatVisionOutput, mimeForPath, readImageBytes, resolveConfig } from "./core.js";
import { mountConfigWindow } from "./config-window.js";

export { Config } from "./core.js";

/**
 * dsh-read-image: register the `read_image_vision` tool.
 *
 * Principle:
 *   1. base64-encode the requested image file;
 *   2. send it as a data URL to a dedicated pure vision model through an
 *      OpenAI-compatible chat/completions endpoint;
 *   3. return the vision model's text answer to the calling main model.
 *
 * This makes images readable even when the main model has no vision
 * capability or the conversation route cannot carry image input (unlike the
 * built-in `read_image` tool, which gates on the route declaring `image`
 * input).
 * @module dsh-read-image
 */

/** Plugin identity; the loader row `name` must match this. */
const name = "read-image";

/** Hard dependencies: tool registry, prompt registry, and (web profile) the
 * webServer service — apply waits until all are mounted, so the config
 * floating window's routes and index injection register after the webserver
 * exists. */
const inject = ["tools", "systemPrompt", "webServer"];

/** Register the `read_image_vision` tool into the given context. */
function apply(ctx, config) {
	const resolved = resolveConfig(config ?? {});
	ctx.systemPrompt.section({
		name: "tool:read_image_vision",
		order: 110,
		text: "Use the read_image_vision tool to understand an image when the current model cannot receive images directly: it base64-encodes the file, asks a dedicated vision model through the plugin API, and returns the text description to you. Prefer it over read_image whenever the conversation cannot carry image input."
	});
	ctx.tools.register(defineTool({
		name: "read_image_vision",
		description: "Read an image file and return its content described by a dedicated vision model. Base64-encodes the image and sends it to the configured vision model API (OpenAI-compatible chat completions), returning the model's text answer. Use this when the current model has no vision capability or the conversation cannot carry image input.",
		parameters: {
			file_path: {
				type: "string",
				required: true,
				description: "Path to the image file (PNG/JPEG/WebP/GIF), resolved by the filesystem backend."
			},
			question: {
				type: "string",
				description: "Optional question about the image; when omitted, the vision model produces a full description."
			}
		},
		output: {
			schema: {
				type: "object",
				additionalProperties: false,
				properties: {
					content: {
						type: "string",
						required: true
					},
					path: {
						type: "string",
						required: true
					},
					model: {
						type: "string",
						required: true
					}
				}
			},
			render: (_args, value) => [{
				type: "text",
				text: formatVisionOutput(value)
			}]
		},
		timeoutMs: resolved.timeoutMs,
		isConcurrencySafe: () => true,
		async execute(args, exec) {
			const filePath = args.file_path.trim();
			if (filePath.length === 0) throw new Error("read_image_vision: file_path must be a non-empty string");
			const mime = mimeForPath(filePath);
			if (mime === undefined) {
				throw new Error(`read_image_vision: cannot read "${filePath}": only PNG/JPEG/WebP/GIF paths are supported`);
			}
			const { data, displayPath } = await readImageBytes(ctx, exec, resolved, filePath);
			const dataUrl = `data:${mime};base64,${data.toString("base64")}`;
			const prompt = args.question !== undefined && args.question.trim().length > 0
				? args.question.trim()
				: DEFAULT_QUESTION;
			const content = await callVisionModel(resolved, prompt, dataUrl, exec.signal);
			return {
				content,
				path: displayPath,
				model: resolved.model
			};
		},
		presentCall(args) {
			return {
				card: "generic",
				title: `Read image via vision: ${args.file_path}`,
				kind: "read",
				locations: [{ path: args.file_path }]
			};
		}
	}));

	// Web profile only: the floating config window (bottom-right button) for
	// the user to paste their own vision API key — never through the chat.
	const webServer = ctx.get("webServer");
	if (webServer !== undefined) mountConfigWindow(ctx, resolved, webServer);
}

export { apply, inject, name };
