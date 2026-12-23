#!/usr/bin/env node
/**
 * Agent usability eval harness for demoreel.
 *
 * Runs cheap OpenRouter models sequentially inside isolated sandboxes (with only `skills/demoreel/SKILL.md`
 * in the system prompt) and captures every LLM turn, tool call, argument, error, file revision,
 * token/cost metric, and rendered contact sheet into `eval/out/<timestamp>/`.
 *
 * Usage:
 *   bun run eval
 *   bun run eval --models google/gemini-2.5-flash-lite,openai/gpt-4.1-mini --mode mcp
 *   bun run eval --mode cli --max-turns 14
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { validateProject } from "../src/render.ts";
import { lintVoiceCues } from "../src/voice.ts";

const EVAL_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(EVAL_DIR, "..");
const SKILL_PATH = path.join(REPO_ROOT, "skills", "demoreel", "SKILL.md");
const CLI_JS = path.join(REPO_ROOT, "dist", "cli.js");

const DEFAULT_MODELS = ["google/gemini-3.1-flash-lite", "anthropic/claude-haiku-5.5", "openai/gpt-5-mini"];

const TASK_PROMPTS: Record<"tasklet" | "canvas", string> = {
	tasklet: `Create a polished 15-25 second product demo video for the local web app in \`./app\` (use \`serve: "./app"\` in your scenario).

Requirements:
1. Show adding a new high-priority task, toggling a task complete, and filtering with the keyboard shortcut or filter buttons.
2. Redact the visible workspace API key in the top-right header so it is never readable (even on frame 0).
3. Include at least one directional arrow or highlight calling out a key UI element, plus subtle captions and a small corner watermark using \`./app/logo.svg\`.
4. Add short, natural voiceover narration using free Edge TTS (\`scene.say\`) synced with the actions.
5. Render the MP4 (use quality \`"medium"\` for fast iteration) and review the resulting contact sheet + voice lint to make sure there are no overlaps, clipped speech, or broken visuals. Fix any issues you spot before finishing.

Your workspace root is the current directory (\`.\`), containing \`./app/index.html\` and \`./app/logo.svg\`. Save your scenario as \`demo.scenario.ts\` and render into \`./out/demo\`.`,

	canvas: `Create a polished 12-20 second dark-mode product demo video for the interactive 3D canvas app in \`./app\` (use \`serve: "./app"\` in your scenario).

Requirements:
1. Use dark mode styling (\`colorScheme: "dark"\`, deep dark wallpaper gradient) and \`clickRipple: true\`.
2. Switch color presets (e.g. Sunset, Mint), drag the 3D viewport canvas with \`scene.drag()\` to orbit the prism, and drag/adjust the Scale or Glow slider.
3. Add short voiceover narration using free Edge TTS (\`scene.say\`) AND layer the local background music bed \`./audio/bed.wav\` with auto-ducking (\`music: { src: "./audio/bed.wav", volume: 0.2, duck: 0.3 }\`).
4. Note the canvas uses continuous \`requestAnimationFrame\` animation, so configure \`trimIdle\` cleanly if used.
5. Render the MP4 (quality \`"medium"\`) and visually verify the contact sheet + voice lint before finishing.

Your workspace root is the current directory (\`.\`), containing \`./app/index.html\` and \`./audio/bed.wav\`. Save your scenario as \`demo.scenario.ts\` and render into \`./out/demo\`.`,
};

interface EvalConfig {
	models: string[];
	mode: "mcp" | "cli";
	task: "tasklet" | "canvas";
	maxTurns: number;
	outRoot: string;
}

interface OpenRouterTool {
	type: "function";
	function: { name: string; description: string; parameters: Record<string, unknown> };
}

interface ChatMessage {
	role: "system" | "user" | "assistant" | "tool";
	content: string | Array<{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }>;
	tool_calls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }>;
	tool_call_id?: string;
}

interface ToolTrace {
	kind: "tool";
	turn: number;
	id: string;
	name: string;
	args: unknown;
	durationMs: number;
	ok: boolean;
	isError: boolean;
	errorSummary?: string;
	outputChars: number;
	imageCount: number;
	outputPreview: string;
}

interface LlmTrace {
	kind: "llm";
	turn: number;
	durationMs: number;
	finishReason: string | null;
	usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number; cost?: number };
	assistantText: string;
	toolCalls: Array<{ id: string; name: string; args: unknown }>;
}

interface ModelReport {
	model: string;
	mode: "mcp" | "cli";
	runDir: string;
	turns: number;
	toolCalls: number;
	toolErrors: ToolTrace[];
	durationMs: number;
	promptTokens: number;
	completionTokens: number;
	costUsd: number;
	inspectedFirst: boolean;
	dryRanBeforeRun: boolean;
	projectValid: boolean;
	changedByNormalize: string[];
	hasMp4: boolean;
	mp4Bytes: number;
	hasVideoStream: boolean;
	hasAudioStream: boolean;
	hasVtt: boolean;
	hasSheet: boolean;
	sheetPath?: string;
	markKinds: string[];
	voiceErrors: number;
	voiceWarnings: number;
	scenarioRevisions: number;
	finalMessage: string;
	fatalError?: string;
}

function parseCliArgs(argv: string[]): EvalConfig {
	let models = DEFAULT_MODELS;
	let mode: "mcp" | "cli" = "mcp";
	let task: "tasklet" | "canvas" = "tasklet";
	let maxTurns = 14;
	const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
	let outRoot = path.join(EVAL_DIR, "out", stamp);

	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--models" && argv[i + 1]) {
			models = argv[++i]
				.split(",")
				.map((s) => s.trim())
				.filter(Boolean);
		} else if (a === "--mode" && argv[i + 1]) {
			const m = argv[++i];
			if (m !== "mcp" && m !== "cli") throw new Error("--mode must be mcp or cli");
			mode = m;
		} else if (a === "--task" && argv[i + 1]) {
			const t = argv[++i];
			if (t !== "tasklet" && t !== "canvas") throw new Error("--task must be tasklet or canvas");
			task = t;
		} else if (a === "--max-turns" && argv[i + 1]) {
			maxTurns = Math.max(1, Number(argv[++i]));
		} else if (a === "--out" && argv[i + 1]) {
			outRoot = path.resolve(argv[++i]);
		}
	}
	return { models, mode, task, maxTurns, outRoot };
}

function makeAmbientBedWav(durationSec = 4, sampleRate = 24000): Buffer {
	const numSamples = Math.round(durationSec * sampleRate);
	const dataSize = numSamples * 2;
	const buf = Buffer.alloc(44 + dataSize);
	buf.write("RIFF", 0);
	buf.writeUInt32LE(36 + dataSize, 4);
	buf.write("WAVE", 8);
	buf.write("fmt ", 12);
	buf.writeUInt32LE(16, 16);
	buf.writeUInt16LE(1, 20);
	buf.writeUInt16LE(1, 22);
	buf.writeUInt32LE(sampleRate, 24);
	buf.writeUInt32LE(sampleRate * 2, 28);
	buf.writeUInt16LE(2, 32);
	buf.writeUInt16LE(16, 34);
	buf.write("data", 36);
	buf.writeUInt32LE(dataSize, 40);
	const freqs = [220, 277.18, 329.63, 440]; // warm A major ambient chord
	for (let i = 0; i < numSamples; i++) {
		const t = i / sampleRate;
		const env = Math.min(1, t / 0.25, (durationSec - t) / 0.25);
		const sig = freqs.reduce((acc, f) => acc + Math.sin(2 * Math.PI * f * t), 0) / freqs.length;
		buf.writeInt16LE(Math.round(sig * env * 6000), 44 + i * 2);
	}
	return buf;
}

function slugify(model: string): string {
	return model.replace(/[^a-z0-9._-]+/gi, "_");
}

function resolveInside(root: string, rel: string): string {
	const resolved = path.resolve(root, rel);
	if (resolved !== root && !resolved.startsWith(root + path.sep)) {
		throw new Error(`path escapes sandbox: ${rel}`);
	}
	return resolved;
}

function setupSandbox(runDir: string, task: "tasklet" | "canvas"): string {
	const ws = path.join(runDir, "workspace");
	fs.mkdirSync(ws, { recursive: true });
	const srcApp = path.join(EVAL_DIR, task === "canvas" ? "canvas-app" : "app");
	fs.cpSync(srcApp, path.join(ws, "app"), { recursive: true });
	if (task === "canvas") {
		fs.mkdirSync(path.join(ws, "audio"), { recursive: true });
		fs.writeFileSync(path.join(ws, "audio", "bed.wav"), makeAmbientBedWav(4));
	}
	fs.writeFileSync(
		path.join(ws, "package.json"),
		JSON.stringify({ name: "demoreel-eval-ws", private: true, type: "module" }, null, 2) + "\n",
	);
	const scopeDir = path.join(ws, "node_modules", "@phil65");
	fs.mkdirSync(scopeDir, { recursive: true });
	fs.symlinkSync(REPO_ROOT, path.join(scopeDir, "demoreel"), "dir");
	const binDir = path.join(ws, "node_modules", ".bin");
	fs.mkdirSync(binDir, { recursive: true });
	fs.symlinkSync(CLI_JS, path.join(binDir, "demoreel"), "file");
	return ws;
}

function buildWorkspaceTools(mode: "mcp" | "cli"): OpenRouterTool[] {
	const tools: OpenRouterTool[] = [
		{
			type: "function",
			function: {
				name: "list_files",
				description: "List files in a directory inside the workspace (default '.').",
				parameters: {
					type: "object",
					properties: { dir: { type: "string", description: "Relative directory path (default '.')." } },
				},
			},
		},
		{
			type: "function",
			function: {
				name: "read_file",
				description: "Read a UTF-8 text file inside the workspace.",
				parameters: {
					type: "object",
					properties: { path: { type: "string", description: "Relative file path." } },
					required: ["path"],
				},
			},
		},
		{
			type: "function",
			function: {
				name: "write_file",
				description: "Create or overwrite a UTF-8 text file inside the workspace.",
				parameters: {
					type: "object",
					properties: {
						path: { type: "string", description: "Relative file path." },
						content: { type: "string", description: "Full file contents." },
					},
					required: ["path", "content"],
				},
			},
		},
	];
	if (mode === "cli") {
		tools.push(
			{
				type: "function",
				function: {
					name: "run_command",
					description: "Run a shell command inside the workspace (use `demoreel ...` to invoke the CLI).",
					parameters: {
						type: "object",
						properties: { command: { type: "string", description: "Bash command to run." } },
						required: ["command"],
					},
				},
			},
			{
				type: "function",
				function: {
					name: "view_image",
					description: "Inspect a PNG image file inside the workspace (e.g. contact sheet or frame PNG).",
					parameters: {
						type: "object",
						properties: { path: { type: "string", description: "Relative path to PNG file." } },
						required: ["path"],
					},
				},
			},
		);
	}
	return tools;
}

async function callOpenRouter(
	apiKey: string,
	model: string,
	messages: ChatMessage[],
	tools: OpenRouterTool[],
): Promise<{
	message: ChatMessage;
	finishReason: string | null;
	usage?: LlmTrace["usage"];
}> {
	const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
		method: "POST",
		headers: {
			authorization: `Bearer ${apiKey}`,
			"content-type": "application/json",
			"http-referer": "https://github.com/phil65/demoreel",
			"x-title": "demoreel-eval",
		},
		body: JSON.stringify({
			model,
			messages,
			tools,
			tool_choice: "auto",
			temperature: 0.2,
		}),
	});
	const text = await res.text();
	if (!res.ok) {
		throw new Error(`OpenRouter HTTP ${res.status} (${model}): ${text.slice(0, 400)}`);
	}
	const data = JSON.parse(text) as {
		choices?: Array<{ message: ChatMessage; finish_reason?: string | null }>;
		usage?: LlmTrace["usage"];
		error?: { message?: string };
	};
	if (data.error) throw new Error(`OpenRouter error (${model}): ${data.error.message ?? JSON.stringify(data.error)}`);
	const choice = data.choices?.[0];
	if (!choice?.message) throw new Error(`OpenRouter empty response (${model}): ${text.slice(0, 300)}`);
	return { message: choice.message, finishReason: choice.finish_reason ?? null, usage: data.usage };
}

function firstErrorLine(text: string): string {
	const lines = text
		.split("\n")
		.map((l) => l.trim())
		.filter(Boolean);
	const hit = lines.find((l) => /fail|error|not found|invalid|missing|exception|timeout/i.test(l));
	return (hit ?? lines[0] ?? "(empty error)").slice(0, 220);
}

function findOutputs(ws: string): {
	projectPath?: string;
	timelinePath?: string;
	marksPath?: string;
	mp4Path?: string;
	vttPath?: string;
	sheetPath?: string;
} {
	const outBase = path.join(ws, "out");
	const found: Record<string, string | undefined> = {};
	const walk = (dir: string, depth = 0) => {
		if (!fs.existsSync(dir) || depth > 4) return;
		for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
			if (ent.name === "node_modules") continue;
			const full = path.join(dir, ent.name);
			if (ent.isDirectory()) walk(full, depth + 1);
			else if (ent.name.endsWith(".openscreen")) found.projectPath = full;
			else if (ent.name === "timeline.json") found.timelinePath = full;
			else if (ent.name === "marks.json") found.marksPath = full;
			else if (ent.name.endsWith(".mp4") && ent.name !== "recording.mp4") found.mp4Path = full;
			else if (ent.name.endsWith(".vtt")) found.vttPath = full;
			else if (ent.name.endsWith(".png") && /sheet|contact|framesheet|grid|review/i.test(ent.name))
				found.sheetPath = full;
		}
	};
	walk(outBase);
	if (!found.projectPath) walk(ws);
	return found;
}

async function runSingleModel(apiKey: string, model: string, cfg: EvalConfig): Promise<ModelReport> {
	const runDir = path.join(cfg.outRoot, slugify(model));
	const versionsDir = path.join(runDir, "versions");
	const capturesDir = path.join(runDir, "captures");
	fs.mkdirSync(versionsDir, { recursive: true });
	fs.mkdirSync(capturesDir, { recursive: true });

	const ws = setupSandbox(runDir, cfg.task);
	const tracePath = path.join(runDir, "trace.jsonl");
	const appendTrace = (entry: LlmTrace | ToolTrace) => fs.appendFileSync(tracePath, JSON.stringify(entry) + "\n");

	const skill = fs.readFileSync(SKILL_PATH, "utf8");
	const systemPrompt = [
		"You are an autonomous developer agent testing the `demoreel` tool.",
		"Follow the demoreel skill instructions below carefully. Work strictly inside the current workspace directory.",
		cfg.mode === "mcp"
			? "You have demoreel MCP tools plus `list_files`, `read_file`, and `write_file`. When a tool returns a contact sheet image, inspect it carefully before concluding."
			: "You have `list_files`, `read_file`, `write_file`, and `run_command`. Invoke the CLI as `demoreel ...`.",
		"",
		"---",
		skill,
	].join("\n");

	// Optional CLI shim dir so `demoreel ...` invokes our local built dist/cli.js
	let cliBinDir: string | undefined;
	if (cfg.mode === "cli") {
		cliBinDir = path.join(runDir, "bin");
		fs.mkdirSync(cliBinDir, { recursive: true });
		const shim = path.join(cliBinDir, "demoreel");
		fs.writeFileSync(shim, `#!/usr/bin/env bash\nexec "${process.execPath}" "${CLI_JS}" "$@"\n`, { mode: 0o755 });
	}

	let mcpClient: Client | null = null;
	const mcpToolNames = new Set<string>();
	const tools: OpenRouterTool[] = [...buildWorkspaceTools(cfg.mode)];

	if (cfg.mode === "mcp") {
		const transport = new StdioClientTransport({
			command: process.execPath,
			args: [CLI_JS, "mcp"],
			cwd: ws,
		});
		mcpClient = new Client({ name: "demoreel-eval", version: "1.0.0" });
		await mcpClient.connect(transport);
		const listed = await mcpClient.listTools();
		for (const t of listed.tools) {
			mcpToolNames.add(t.name);
			tools.push({
				type: "function",
				function: {
					name: t.name,
					description: t.description ?? t.title ?? t.name,
					parameters: (t.inputSchema as Record<string, unknown>) ?? { type: "object", properties: {} },
				},
			});
		}
	}

	const messages: ChatMessage[] = [
		{ role: "system", content: systemPrompt },
		{ role: "user", content: TASK_PROMPTS[cfg.task] },
	];

	const toolTraces: ToolTrace[] = [];
	const toolOrder: string[] = [];
	let writeVersion = 0;
	let turns = 0;
	let promptTokens = 0;
	let completionTokens = 0;
	let costUsd = 0;
	let finalMessage = "";
	let fatalError: string | undefined;
	const tStart = Date.now();

	try {
		for (let turn = 1; turn <= cfg.maxTurns; turn++) {
			turns = turn;
			const tLlm = Date.now();
			const { message, finishReason, usage } = await callOpenRouter(apiKey, model, messages, tools);
			const llmMs = Date.now() - tLlm;
			promptTokens += usage?.prompt_tokens ?? 0;
			completionTokens += usage?.completion_tokens ?? 0;
			costUsd += usage?.cost ?? 0;

			const assistantText = typeof message.content === "string" ? message.content : "";
			const calls = message.tool_calls ?? [];
			appendTrace({
				kind: "llm",
				turn,
				durationMs: llmMs,
				finishReason,
				usage,
				assistantText,
				toolCalls: calls.map((c) => {
					let parsed: unknown = c.function.arguments;
					try {
						parsed = JSON.parse(c.function.arguments || "{}");
					} catch {
						// keep raw string
					}
					return { id: c.id, name: c.function.name, args: parsed };
				}),
			});

			messages.push({
				role: "assistant",
				content: assistantText,
				...(calls.length ? { tool_calls: calls } : {}),
			});

			if (calls.length === 0) {
				finalMessage = assistantText;
				break;
			}

			const pendingImages: Array<{ label: string; dataUrl: string }> = [];

			for (const call of calls) {
				const name = call.function.name;
				toolOrder.push(name);
				let args: Record<string, unknown> = {};
				let parseErr: string | null = null;
				try {
					args = call.function.arguments ? JSON.parse(call.function.arguments) : {};
				} catch (e) {
					parseErr = `Invalid JSON arguments: ${(e as Error).message}`;
				}

				const tTool = Date.now();
				let ok = true;
				let isError = false;
				let outText = "";
				let imageCount = 0;

				if (parseErr) {
					ok = false;
					isError = true;
					outText = parseErr;
				} else {
					try {
						if (name === "list_files") {
							const dir = resolveInside(ws, String(args.dir ?? "."));
							const entries = fs
								.readdirSync(dir, { withFileTypes: true })
								.map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
							outText = entries.join("\n") || "(empty)";
						} else if (name === "read_file") {
							const p = resolveInside(ws, String(args.path ?? ""));
							outText = fs.readFileSync(p, "utf8");
							if (outText.length > 24_000) outText = outText.slice(0, 24_000) + "\n...[truncated]";
						} else if (name === "write_file") {
							const rel = String(args.path ?? "");
							const p = resolveInside(ws, rel);
							const content = String(args.content ?? "");
							fs.mkdirSync(path.dirname(p), { recursive: true });
							fs.writeFileSync(p, content);
							writeVersion++;
							fs.writeFileSync(
								path.join(versionsDir, `v${String(writeVersion).padStart(2, "0")}-${path.basename(rel)}`),
								content,
							);
							outText = `wrote ${rel} (${content.length} bytes)`;
						} else if (name === "run_command" && cliBinDir) {
							const cmd = String(args.command ?? "");
							const res = spawnSync("bash", ["-lc", cmd], {
								cwd: ws,
								env: { ...process.env, PATH: `${cliBinDir}:${process.env.PATH ?? ""}` },
								encoding: "utf8",
								timeout: 240_000,
							});
							const combined = [res.stdout, res.stderr].filter(Boolean).join("\n").trim();
							if (res.status !== 0) {
								ok = false;
								isError = true;
								outText = `exit ${res.status ?? "timeout"}\n${combined}`;
							} else {
								outText = combined || "(ok)";
							}
							if (outText.length > 16_000) outText = outText.slice(-16_000);
						} else if (name === "view_image") {
							const p = resolveInside(ws, String(args.path ?? ""));
							const data = fs.readFileSync(p).toString("base64");
							imageCount = 1;
							pendingImages.push({ label: String(args.path), dataUrl: `data:image/png;base64,${data}` });
							outText = `loaded image ${args.path}`;
						} else if (mcpClient && mcpToolNames.has(name)) {
							// Long-running renders can exceed MCP's 60s default; use 5m timeout + reset on progress.
							const res = await mcpClient.callTool(
								{ name, arguments: args },
								{ timeout: 300_000, resetTimeoutOnProgress: true },
							);
							const blocks =
								(res.content as Array<{ type: string; text?: string; data?: string; mimeType?: string }>) ?? [];
							const textParts: string[] = [];
							for (const b of blocks) {
								if (b.type === "text" && b.text) textParts.push(b.text);
								if (b.type === "image" && b.data) {
									imageCount++;
									const imgFile = path.join(
										capturesDir,
										`turn-${String(turn).padStart(2, "0")}-${name}-${imageCount}.png`,
									);
									fs.writeFileSync(imgFile, Buffer.from(b.data, "base64"));
									pendingImages.push({
										label: `Image returned by ${name} on turn ${turn}`,
										dataUrl: `data:${b.mimeType ?? "image/png"};base64,${b.data}`,
									});
								}
							}
							outText = textParts.join("\n");
							if (res.isError) {
								ok = false;
								isError = true;
							}
						} else {
							ok = false;
							isError = true;
							outText = `Unknown tool: ${name}`;
						}
					} catch (e) {
						ok = false;
						isError = true;
						outText = (e as Error).message ?? String(e);
					}
				}

				const toolMs = Date.now() - tTool;
				const trace: ToolTrace = {
					kind: "tool",
					turn,
					id: call.id,
					name,
					args,
					durationMs: toolMs,
					ok,
					isError,
					...(isError ? { errorSummary: firstErrorLine(outText) } : {}),
					outputChars: outText.length,
					imageCount,
					outputPreview: outText.slice(0, 600),
				};
				toolTraces.push(trace);
				appendTrace(trace);
				console.error(
					`  [${model}] t${turn} ${name} -> ${isError ? `ERR (${trace.errorSummary})` : `ok`} (${(toolMs / 1000).toFixed(1)}s${imageCount ? `, +${imageCount} img` : ""})`,
				);

				messages.push({
					role: "tool",
					tool_call_id: call.id,
					content: outText || "(ok)",
				});
			}

			if (pendingImages.length > 0) {
				messages.push({
					role: "user",
					content: [
						{
							type: "text",
							text: "Here are the PNG image(s) returned by the tool(s) above. Visually inspect them for layout, readability, redaction, arrows/highlights, and pacing.",
						},
						...pendingImages.map((img) => ({ type: "image_url" as const, image_url: { url: img.dataUrl } })),
					],
				});
			}
		}
	} catch (e) {
		fatalError = (e as Error).message ?? String(e);
		console.error(`  [${model}] FATAL: ${fatalError}`);
	} finally {
		await mcpClient?.close().catch(() => {});
	}

	// Objective post-run grading
	const outputs = findOutputs(ws);
	let projectValid = false;
	let changedByNormalize: string[] = [];
	if (outputs.projectPath && fs.existsSync(outputs.projectPath)) {
		const v = await validateProject(outputs.projectPath);
		projectValid = v.valid;
		changedByNormalize = v.changedByNormalize;
	}
	const mp4Bytes = outputs.mp4Path && fs.existsSync(outputs.mp4Path) ? fs.statSync(outputs.mp4Path).size : 0;
	let hasVideoStream = false;
	let hasAudioStream = false;
	if (outputs.mp4Path && mp4Bytes > 0) {
		const probe = spawnSync(
			"ffprobe",
			["-v", "error", "-show_entries", "stream=codec_type", "-of", "json", outputs.mp4Path],
			{
				encoding: "utf8",
			},
		);
		if (probe.status === 0) {
			const streams = JSON.parse(probe.stdout).streams as Array<{ codec_type: string }>;
			hasVideoStream = streams.some((s) => s.codec_type === "video");
			hasAudioStream = streams.some((s) => s.codec_type === "audio");
		}
	}

	let markKinds: string[] = [];
	if (outputs.marksPath && fs.existsSync(outputs.marksPath)) {
		try {
			const m = JSON.parse(fs.readFileSync(outputs.marksPath, "utf8")) as { regions?: Array<{ kind?: string }> };
			markKinds = [...new Set((m.regions ?? []).map((r) => r.kind).filter((k): k is string => Boolean(k)))].sort();
		} catch {
			// ignore
		}
	}

	let voiceErrors = 0;
	let voiceWarnings = 0;
	if (outputs.timelinePath && fs.existsSync(outputs.timelinePath)) {
		try {
			const tl = JSON.parse(fs.readFileSync(outputs.timelinePath, "utf8"));
			if (tl.voiceCues?.length) {
				const findings = lintVoiceCues(tl.voiceCues, tl.outputDurationMs ?? 0, tl.trimRegions, tl.speedRegions);
				voiceErrors = findings.filter((f) => f.severity === "error").length;
				voiceWarnings = findings.filter((f) => f.severity === "warning").length;
			}
		} catch {
			// ignore
		}
	}

	const firstWriteIdx = toolOrder.indexOf("write_file");
	const firstInspectIdx = toolOrder.findIndex((t) => t === "inspect_page" || t === "read_file");
	const firstDryRunIdx = toolOrder.indexOf("dry_run_scenario");
	const firstRunIdx = toolOrder.indexOf("run_scenario");

	return {
		model,
		mode: cfg.mode,
		runDir,
		turns,
		toolCalls: toolTraces.length,
		toolErrors: toolTraces.filter((t) => t.isError),
		durationMs: Date.now() - tStart,
		promptTokens,
		completionTokens,
		costUsd,
		inspectedFirst: firstInspectIdx !== -1 && (firstWriteIdx === -1 || firstInspectIdx < firstWriteIdx),
		dryRanBeforeRun: firstDryRunIdx !== -1 && (firstRunIdx === -1 || firstDryRunIdx < firstRunIdx),
		projectValid,
		changedByNormalize,
		hasMp4: mp4Bytes > 10_000,
		mp4Bytes,
		hasVideoStream,
		hasAudioStream,
		hasVtt: Boolean(outputs.vttPath && fs.existsSync(outputs.vttPath)),
		hasSheet: Boolean(outputs.sheetPath && fs.existsSync(outputs.sheetPath)),
		sheetPath: outputs.sheetPath,
		markKinds,
		voiceErrors,
		voiceWarnings,
		scenarioRevisions: writeVersion,
		finalMessage,
		fatalError,
	};
}

function renderReport(reports: ModelReport[]): string {
	const lines: string[] = [
		"# demoreel Agent Usability Eval Report",
		"",
		"| Model | Pass | Turns | Tools | Errors | Revisions | Time | Cost | Inspect 1st | Dry-run 1st | MP4+AAC | Voice Lint | Marks |",
		"| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | :---: | :---: | :---: | --- | --- |",
	];
	for (const r of reports) {
		const pass =
			r.projectValid && r.hasMp4 && r.hasVideoStream && r.hasAudioStream && r.voiceErrors === 0 && !r.fatalError;
		const cost = r.costUsd > 0 ? `$${r.costUsd.toFixed(4)}` : "-";
		const mp4 = r.hasMp4 ? `${(r.mp4Bytes / 1024).toFixed(0)}KB${r.hasAudioStream ? "+AAC" : " (no audio)"}` : "none";
		const vlint = `${r.voiceErrors}E/${r.voiceWarnings}W`;
		lines.push(
			`| \`${r.model}\` | ${pass ? "PASS" : "FAIL"} | ${r.turns} | ${r.toolCalls} | ${r.toolErrors.length} | ${r.scenarioRevisions} | ${(r.durationMs / 1000).toFixed(1)}s | ${cost} | ${r.inspectedFirst ? "yes" : "no"} | ${r.dryRanBeforeRun ? "yes" : "no"} | ${mp4} | ${vlint} | ${r.markKinds.join(", ") || "-"} |`,
		);
	}
	lines.push("");

	for (const r of reports) {
		lines.push(`## ${r.model}`);
		lines.push(`- Run dir: \`${r.runDir}\``);
		if (r.sheetPath) lines.push(`- Contact sheet: \`${r.sheetPath}\``);
		if (r.fatalError) lines.push(`- **Fatal error:** ${r.fatalError}`);
		if (r.changedByNormalize.length) lines.push(`- **changedByNormalize:** ${r.changedByNormalize.join(", ")}`);
		if (r.toolErrors.length === 0) {
			lines.push("- **Tool errors:** none");
		} else {
			lines.push(`- **Tool errors (${r.toolErrors.length}):**`);
			for (const e of r.toolErrors) {
				lines.push(`  - Turn ${e.turn} \`${e.name}\`: ${e.errorSummary}`);
			}
		}
		lines.push("");
	}
	return lines.join("\n");
}

async function main() {
	const apiKey = process.env.OPENROUTER_API_KEY;
	if (!apiKey) {
		console.error("error: OPENROUTER_API_KEY is not set");
		process.exit(1);
	}
	if (!fs.existsSync(CLI_JS)) {
		console.error("error: dist/cli.js not built yet — run `bun run build:lib` first");
		process.exit(1);
	}
	const cfg = parseCliArgs(process.argv.slice(2));
	fs.mkdirSync(cfg.outRoot, { recursive: true });
	console.error(`demoreel eval (${cfg.mode} mode, task=${cfg.task}) -> ${cfg.outRoot}`);
	console.error(`models: ${cfg.models.join(", ")}`);

	const reports: ModelReport[] = [];
	for (const model of cfg.models) {
		console.error(`\n=== Running ${model} ===`);
		const rep = await runSingleModel(apiKey, model, cfg);
		reports.push(rep);
		fs.writeFileSync(path.join(rep.runDir, "summary.json"), JSON.stringify(rep, null, 2));
	}

	const md = renderReport(reports);
	const reportPath = path.join(cfg.outRoot, "report.md");
	fs.writeFileSync(reportPath, md);
	console.log(`\n${md}`);
	console.error(`Report written to ${reportPath}`);
}

main().catch((e) => {
	console.error(e);
	process.exit(1);
});
