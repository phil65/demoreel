/**
 * Official MCP server for demoreel (`demoreel mcp`, stdio transport).
 *
 * Exposes the full inspect -> dry-run -> record/render -> contact-sheet -> frame-check -> rezoom -> gif
 * loop with inline PNG images and live `notifications/progress` updates during renders.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";
import { parseSize } from "./args.ts";
import { outputFiles, rezoom } from "./compose.ts";
import { checkFfmpeg, DemoreelError, detectGpu, launchChromium } from "./env.ts";
import { exportGif } from "./gif.ts";
import { loadScenario } from "./load.ts";
import { type MusicConfig, normalizeMusicConfig } from "./music.ts";
import { validateWallpaper } from "./openscreen.ts";
import { dryRunScenario, type RecordOptions, recordScenario, resolveStorageState } from "./record.ts";
import { renderProject, validateProject } from "./render.ts";
import { extractFrame, findFramesheet, reviewSheet } from "./sheet.ts";
import { loadStage, renderStage, type RenderStageOptions } from "./stage.ts";
import { parseStage, type ScenarioStage, scenarioStage, type StageSpec, stageSchema } from "./stage-spec.ts";
import type { Depth } from "./types.ts";
import { formatDryRunVoiceSummary, formatVoiceSummary, lintVoiceCues, type VoiceConfig } from "./voice.ts";
import type { ZoomOptions } from "./zoom.ts";

type ToolContent = { type: "text"; text: string } | { type: "image"; data: string; mimeType: "image/png" };

function pngBlock(filePath: string): ToolContent | null {
	if (!fs.existsSync(filePath)) return null;
	return { type: "image", data: fs.readFileSync(filePath).toString("base64"), mimeType: "image/png" };
}

function resolveVideoTarget(targetPath: string): { videoPath: string; marksPath?: string } {
	const p = path.resolve(targetPath);
	if (fs.existsSync(p) && fs.statSync(p).isDirectory()) {
		const { video, marks } = outputFiles(p);
		return { videoPath: video, marksPath: marks };
	}
	return { videoPath: p, marksPath: path.join(path.dirname(p), "marks.json") };
}

function readPackageVersion(): string {
	try {
		const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
		return pkg.version ?? "0.0.0";
	} catch {
		return "0.0.0";
	}
}

interface ProgressCtx {
	mcpReq?: {
		_meta?: { progressToken?: string | number };
		notify?: (notification: { method: "notifications/progress"; params: Record<string, unknown> }) => Promise<void>;
	};
}

function makeProgressNotifier(ctx: ProgressCtx) {
	const token = ctx.mcpReq?._meta?.progressToken;
	const notify = ctx.mcpReq?.notify;
	let lastSent = -1;
	return (progress: number, message?: string) => {
		if (token === undefined || !notify) return;
		const pct = Math.min(100, Math.max(0, Math.round(progress)));
		if (pct === lastSent && !message) return;
		lastSent = pct;
		void notify({
			method: "notifications/progress",
			params: { progressToken: token, progress: pct, total: 100, ...(message ? { message } : {}) },
		}).catch(() => {});
	};
}

const logStderr = (msg: string) => console.error(msg);

/** Renders a stage and reviews it: summary for the tool result plus the contact sheet. */
async function stageResult(
	spec: StageSpec,
	opts: RenderStageOptions & { frames?: number; gif?: boolean },
	extra: Record<string, unknown> = {},
): Promise<ToolContent[]> {
	const { marks, marksPath, outputPath, ...r } = await renderStage(spec, { ...opts, log: logStderr });
	const gif = opts.gif ? await exportGif(outputPath) : undefined;
	const sheet = await reviewSheet(outputPath, {
		outDir: r.outDir,
		marks: marksPath,
		frames: opts.frames,
		log: logStderr,
	});
	const camera = marks.regions.filter((m) => m.kind === "camera").map((m) => `${m.start}s ${m.label}`);
	const summary = {
		...extra,
		...r,
		videoPath: outputPath,
		...(gif ? { gifPath: gif.outputPath, gifBytes: gif.bytes } : {}),
		marksPath,
		camera,
		sheetPath: sheet.sheet,
		sheetTool: sheet.tool,
		...(sheet.summary ? { framesheetSummary: sheet.summary } : {}),
	};
	const img = pngBlock(sheet.sheet);
	return [{ type: "text", text: JSON.stringify(summary, null, 2) }, ...(img ? [img] : [])];
}

/** Creates a configured demoreel `McpServer` instance (connect to stdio or any MCP transport). */
export function createMcpServer() {
	const server = new McpServer(
		{ name: "demoreel", version: readPackageVersion() },
		{
			instructions:
				"demoreel records scripted Playwright product demos with smooth cursor motion, auto-zoom, captions, keycap HUDs, voiceover narration (scene.say), and OpenScreen MP4/GIF rendering. Follow the loop: inspect_page -> write scenario -> dry_run_scenario (validates selectors and warms voice cache) -> run_scenario -> inspect contact sheet + voice lint (and inspect_frame for dense UI) -> rezoom or refine.",
		},
	);

	server.registerTool(
		"doctor",
		{
			title: "Check demoreel environment",
			description: "Checks Chromium, ffmpeg, hardware GPU acceleration, and framesheet availability.",
			inputSchema: z.object({}),
			annotations: { readOnlyHint: true, openWorldHint: false },
		},
		async () => {
			let chromium: string;
			try {
				const b = await launchChromium();
				chromium = b.version();
				await b.close();
			} catch (e) {
				chromium = `error: ${(e as Error).message.split("\n")[0]}`;
			}
			let ffmpeg = "ok";
			try {
				checkFfmpeg();
			} catch (e) {
				ffmpeg = `error: ${(e as Error).message.split("\n")[0]}`;
			}
			const gpu = await detectGpu();
			const fsCmd = findFramesheet();
			const info = {
				version: readPackageVersion(),
				node: process.version,
				platform: process.platform,
				chromium,
				ffmpeg,
				gpu,
				framesheet: fsCmd ? `${fsCmd.cmd} ${fsCmd.args.join(" ")}`.trim() : null,
			};
			return { content: [{ type: "text", text: JSON.stringify(info, null, 2) }] };
		},
	);

	server.registerTool(
		"inspect_page",
		{
			title: "Inspect a URL or scenario end state",
			description:
				"Returns the ARIA accessibility snapshot (YAML tree) and an optional inline PNG screenshot of a URL, or dry-runs a scenario file (its code runs with the server's rights) and inspects its end/failure state.",
			inputSchema: z.object({
				target: z.string().describe("HTTP(S) URL or path to a *.scenario.ts/.mts/.mjs file."),
				screenshot: z.boolean().optional().default(true).describe("Return an inline PNG screenshot (default true)."),
				viewport: z.string().optional().describe("Optional WxH viewport override, e.g. '1280x800'."),
				state: z.string().optional().describe("Optional Playwright storageState JSON file path."),
			}),
			annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
		},
		async ({ target, screenshot, viewport, state }) => {
			if (/\.(png|jpe?g|webp|gif|mp4|webm)$/i.test(target)) {
				return {
					isError: true,
					content: [
						{
							type: "text",
							text: `inspect_page expects an HTTP(S) URL or a *.scenario.ts/.js file, not "${target}". Use inspect_frame on an MP4/output dir to inspect a rendered frame.`,
						},
					],
				};
			}
			const isUrl = /^https?:\/\//i.test(target);
			let aria = "";
			let summary: string;
			let screenshotBuf: Buffer | null = null;
			if (isUrl) {
				const vp = viewport ? parseSize(viewport) : { width: 1280, height: 800 };
				const storageState = resolveStorageState(state);
				const browser = await launchChromium();
				try {
					const ctx = await browser.newContext({ viewport: vp, ...(storageState ? { storageState } : {}) });
					const page = await ctx.newPage();
					await page.goto(target, { waitUntil: "load" });
					aria = await page.locator("body").ariaSnapshot();
					if (screenshot) screenshotBuf = await page.screenshot();
					summary = `Inspected URL ${target} (${vp.width}x${vp.height})`;
				} finally {
					await browser.close().catch(() => {});
				}
			} else {
				const file = path.resolve(target);
				const scenario = await loadScenario(file);
				const overrides: NonNullable<RecordOptions["overrides"]> = {};
				if (viewport) overrides.viewport = parseSize(viewport);
				const res = await dryRunScenario(scenario, {
					scenarioFile: file,
					overrides,
					storageState: state,
					atEnd: async (page) => {
						aria = await page.locator("body").ariaSnapshot();
						if (screenshot) screenshotBuf = await page.screenshot();
					},
				});
				summary = res.ok
					? `Dry-run "${scenario.name}": ${res.actions.length} actions ok (${(res.durationMs / 1000).toFixed(1)}s)`
					: `Dry-run "${scenario.name}" FAILED at action #${res.error?.actionIndex}: ${res.error?.message}`;
			}
			const content: ToolContent[] = [{ type: "text", text: `${summary}\n\n${aria}` }];
			if (screenshotBuf) {
				content.push({ type: "image", data: screenshotBuf.toString("base64"), mimeType: "image/png" });
			}
			return { content };
		},
	);

	server.registerTool(
		"dry_run_scenario",
		{
			title: "Dry-run a scenario",
			description:
				"Runs a scenario (its code runs with the server's rights) in fast mode (no sleeps, no ffmpeg, no output files) to verify every selector and action in seconds. On failure, includes the ARIA snapshot and failure screenshot.",
			inputSchema: z.object({
				scenarioPath: z.string().describe("Path to the scenario file (*.scenario.ts/.mts/.mjs)."),
				viewport: z.string().optional().describe("Optional WxH viewport override."),
				state: z.string().optional().describe("Optional Playwright storageState JSON file path."),
				voiceProvider: z
					.enum(["edge", "openai", "openrouter", "elevenlabs", "gemini", "cartesia", "deepgram"])
					.optional()
					.describe("Override voiceover TTS provider."),
				voice: z.string().optional().describe("Override voiceover voice ID."),
				noVoice: z.boolean().optional().describe("Skip TTS synthesis during dry-run."),
			}),
			annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
		},
		async ({ scenarioPath, viewport, state, voiceProvider, voice, noVoice }) => {
			const file = path.resolve(scenarioPath);
			const scenario = await loadScenario(file);
			const overrides: NonNullable<RecordOptions["overrides"]> = {};
			if (viewport) overrides.viewport = parseSize(viewport);
			if (voiceProvider || voice || noVoice) {
				const vc: VoiceConfig = { ...scenario.voice };
				if (voiceProvider) vc.provider = voiceProvider;
				if (voice) vc.voice = voice;
				if (noVoice) vc.enabled = false;
				overrides.voice = vc;
			}
			let failureAria = "";
			let failurePng: Buffer | null = null;
			const res = await dryRunScenario(scenario, {
				scenarioFile: file,
				overrides,
				storageState: state,
				onFailure: async (_err, page) => {
					failureAria = await page
						.locator("body")
						.ariaSnapshot()
						.catch(() => "");
					failurePng = await page.screenshot().catch(() => null);
				},
			});
			const lines = res.actions.map((a, i) => `${i}: ok ${a.kind}${a.label ? ` ${a.label}` : ""}`);
			if (res.voiceCues.length) {
				lines.push("", formatDryRunVoiceSummary(res.voiceCues));
			}
			if (!res.ok && res.error) {
				lines.push(`FAIL action #${res.error.actionIndex}: ${res.error.message}`);
				if (failureAria) lines.push("", "ARIA at failure:", failureAria);
				const content: ToolContent[] = [{ type: "text", text: lines.join("\n") }];
				if (failurePng) {
					content.push({ type: "image", data: (failurePng as Buffer).toString("base64"), mimeType: "image/png" });
				}
				return { isError: true, content };
			}
			const wallpaperError = scenario.stage ? null : validateWallpaper(scenario.look?.wallpaper);
			if (wallpaperError) lines.push(`WARNING run_scenario cannot render this flat: ${wallpaperError}`);
			lines.push(
				`dry-run "${scenario.name}": ${res.actions.length} actions ok (${(res.durationMs / 1000).toFixed(1)}s)`,
			);
			return { content: [{ type: "text", text: lines.join("\n") }] };
		},
	);

	server.registerTool(
		"run_scenario",
		{
			title: "Record and render a demo video",
			description:
				"Records a scenario, writes the OpenScreen project + timeline.json + marks.json, renders the MP4 (and optional GIF), builds the contact sheet, and returns the sheet PNG inline.",
			inputSchema: z.object({
				scenarioPath: z.string().describe("Path to the scenario file (*.scenario.ts/.mts/.mjs)."),
				outDir: z.string().optional().describe("Output directory (default: out/<name>)."),
				quality: z
					.enum(["medium", "good", "source"])
					.optional()
					.default("good")
					.describe("medium (720p), good (1080p, default), or source."),
				fps: z.number().int().min(10).max(60).optional().default(30).describe("Output frame rate (default 30)."),
				speed: z.number().positive().optional().describe("Optional pacing speed multiplier."),
				viewport: z.string().optional().describe("Optional WxH viewport override, e.g. '1280x720'."),
				trimIdle: z.boolean().optional().describe("Cut idle stretches with OpenScreen trim regions."),
				gif: z.boolean().optional().default(false).describe("Also export a palette-optimised GIF next to the MP4."),
				frames: z
					.number()
					.int()
					.min(4)
					.max(32)
					.optional()
					.default(12)
					.describe("Number of contact-sheet tiles (default 12)."),
				state: z.string().optional().describe("Optional Playwright storageState JSON file path."),
				render: z.boolean().optional().default(true).describe("Render MP4 after recording (default true)."),
				voiceProvider: z
					.enum(["edge", "openai", "openrouter", "elevenlabs", "gemini", "cartesia", "deepgram"])
					.optional()
					.describe("Override voiceover TTS provider."),
				voice: z.string().optional().describe("Override voiceover voice ID."),
				noVoice: z.boolean().optional().describe("Disable voiceover synthesis for this run."),
				music: z.string().optional().describe("Background music file path or HTTP(S) URL."),
				musicProvider: z
					.enum(["elevenlabs", "gemini"])
					.optional()
					.describe("AI background music provider (ElevenLabs Music or Google Lyria)."),
				musicPrompt: z.string().optional().describe("Natural-language prompt for AI background music."),
				noMusic: z.boolean().optional().describe("Disable background music for this run."),
				stage: z
					.boolean()
					.optional()
					.describe(
						"Show the recording on a device in 3D space with a moving camera (false: flat, even if the scenario sets `stage`).",
					),
			}),
			annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
		},
		async (args, ctx) => {
			const progress = makeProgressNotifier(ctx as ProgressCtx);
			const file = path.resolve(args.scenarioPath);
			const scenario = await loadScenario(file);
			const overrides: NonNullable<RecordOptions["overrides"]> = {};
			if (args.viewport) overrides.viewport = parseSize(args.viewport);
			if (args.speed !== undefined) overrides.pacing = { ...scenario.pacing, speed: args.speed };
			if (args.trimIdle !== undefined) overrides.trimIdle = args.trimIdle && (scenario.trimIdle || true);
			if (args.voiceProvider || args.voice || args.noVoice) {
				const vc: VoiceConfig = { ...scenario.voice };
				if (args.voiceProvider) vc.provider = args.voiceProvider;
				if (args.voice) vc.voice = args.voice;
				if (args.noVoice) vc.enabled = false;
				overrides.voice = vc;
			}
			const baseMusic = normalizeMusicConfig(scenario.music);
			let effectiveMusic: MusicConfig | undefined =
				baseMusic?.src && !/^https?:\/\//i.test(baseMusic.src) && !path.isAbsolute(baseMusic.src)
					? { ...baseMusic, src: path.resolve(path.dirname(file), baseMusic.src) }
					: baseMusic;
			if (args.music || args.musicProvider || args.musicPrompt || args.noMusic) {
				const mc: MusicConfig = { ...effectiveMusic };
				if (args.noMusic) mc.enabled = false;
				if (args.music) {
					mc.src = /^https?:\/\//i.test(args.music) ? args.music : path.resolve(args.music);
					delete mc.provider;
					delete mc.prompt;
					mc.enabled = true;
				}
				if (args.musicProvider) {
					mc.provider = args.musicProvider;
					delete mc.src;
					mc.enabled = true;
				}
				if (args.musicPrompt) {
					mc.prompt = args.musicPrompt;
					delete mc.src;
					mc.enabled = true;
				}
				effectiveMusic = mc;
				overrides.music = mc;
			}
			const outDir = path.resolve(args.outDir ?? path.join("out", scenario.name));
			const stage = args.stage === false ? false : scenario.stage || args.stage;
			const wallpaperError = stage ? null : validateWallpaper(scenario.look?.wallpaper); // a stage shows no wallpaper
			if (wallpaperError && args.render) throw new DemoreelError(wallpaperError);

			progress(5, `Recording "${scenario.name}"...`);
			const rec = await recordScenario(scenario, {
				outDir,
				scenarioFile: file,
				overrides,
				storageState: args.state,
				log: logStderr,
			});
			const validation = await validateProject(rec.projectPath);
			const summary: Record<string, unknown> = {
				scenario: scenario.name,
				outDir,
				recordedDurationMs: rec.timeline.durationMs,
				outputDurationMs: rec.timeline.outputDurationMs,
				actions: rec.timeline.actions.length,
				zoomRegions: rec.timeline.zoomRegions.length,
				trimRegions: rec.timeline.trimRegions.length,
				valid: validation.valid,
				projectPath: rec.projectPath,
				timelinePath: rec.timelinePath,
				marksPath: rec.marksPath,
			};

			if (wallpaperError) summary.warnings = [wallpaperError];

			const content: ToolContent[] = [];
			if (args.render && stage) {
				const spec = scenarioStage(scenario.name, stage === true ? true : (stage as ScenarioStage));
				if (args.quality === "medium") spec.size ??= { width: 1280, height: 720 };
				const staged = await stageResult(
					spec,
					{
						baseDir: outDir,
						outDir,
						frameRate: args.fps,
						frames: args.frames,
						gif: args.gif,
						...(effectiveMusic ? { music: effectiveMusic } : {}),
						onProgress: (p) => progress(15 + p * 0.75, `Rendering ${Math.round(p)}%`),
					},
					summary,
				);
				content.push(...staged);
			} else if (args.render) {
				fs.rmSync(path.join(outDir, "stage.json"), { force: true }); // of an earlier run with a stage
				const mp4 = path.join(outDir, `${scenario.name}.mp4`);
				const rendered = await renderProject({
					projectPath: rec.projectPath,
					outputPath: mp4,
					frameRate: args.fps,
					quality: args.quality,
					cursor: scenario.cursor,
					...(effectiveMusic ? { music: effectiveMusic } : {}),
					log: logStderr,
					onProgress: (p) => progress(15 + p * 0.75, `Rendering ${Math.round(p)}%`),
				});
				summary.videoPath = rendered.outputPath;
				summary.width = rendered.width;
				summary.height = rendered.height;
				summary.bytes = rendered.bytes;
				summary.gpu = rendered.gpu;
				summary.renderMs = rendered.renderMs;
				if (rendered.audioMuxed) summary.audioMuxed = true;
				if (rendered.musicMuxed) summary.musicMuxed = true;
				if (rendered.vttPath) summary.vttPath = rendered.vttPath;
				if (rendered.warnings.length) summary.warnings = rendered.warnings;
				if (rec.timeline.voiceCues?.length) {
					summary.voiceFindings = lintVoiceCues(
						rec.timeline.voiceCues,
						rec.timeline.outputDurationMs,
						rec.timeline.trimRegions,
						rec.timeline.speedRegions,
					);
					summary.voiceSummary = formatVoiceSummary(
						rec.timeline.voiceCues,
						rec.timeline.outputDurationMs,
						rec.timeline.trimRegions,
						rec.timeline.speedRegions,
					);
				}

				if (args.gif) {
					progress(92, "Exporting GIF...");
					const g = await exportGif(mp4);
					summary.gifPath = g.outputPath;
					summary.gifBytes = g.bytes;
				}

				progress(96, "Building contact sheet...");
				const sheet = await reviewSheet(mp4, {
					outDir,
					marks: rec.marksPath,
					frames: args.frames,
					log: logStderr,
				});
				summary.sheetPath = sheet.sheet;
				summary.sheetTool = sheet.tool;
				if (sheet.summary) summary.framesheetSummary = sheet.summary;

				content.push({ type: "text", text: JSON.stringify(summary, null, 2) });
				const img = pngBlock(sheet.sheet);
				if (img) content.push(img);
			} else {
				content.push({ type: "text", text: JSON.stringify(summary, null, 2) });
			}
			progress(100, "Done");
			return { content };
		},
	);

	server.registerTool(
		"render_stage",
		{
			title: "Show recordings on devices in 3D",
			description:
				"Renders one or more recordings on a laptop / phone / panel in a 3D studio with a moving camera, and returns the contact sheet. Pass `stage` (the scene as data) or `stagePath` (a stage.json, a run's output directory, or a video). Screens may point at scenario files (recorded first), output directories, videos or images. By default the camera follows the recorded actions. To change the scene without recording again, pass the output directory as `stagePath` after editing its stage.json, or set record: false.",
			inputSchema: z.object({
				stage: stageSchema.optional().describe("The scene. Relative `source` paths are resolved against `baseDir`."),
				stagePath: z
					.string()
					.optional()
					.describe("Path to a stage file, a demoreel output directory or a video (instead of `stage`)."),
				baseDir: z
					.string()
					.optional()
					.describe("Directory for relative sources of `stage` (default: working directory)."),
				outDir: z.string().optional().describe("Output directory (default: out/<name>)."),
				record: z
					.boolean()
					.optional()
					.default(true)
					.describe("Record scenario sources; false reuses earlier recordings."),
				state: z.string().optional().describe("Optional Playwright storageState JSON file path for recording."),
				fps: z.number().int().min(10).max(60).optional().default(30),
				frames: z
					.number()
					.int()
					.min(4)
					.max(32)
					.optional()
					.default(12)
					.describe("Number of contact-sheet tiles (default 12)."),
			}),
			annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
		},
		async (args, ctx) => {
			const progress = makeProgressNotifier(ctx as ProgressCtx);
			if (Boolean(args.stage) === Boolean(args.stagePath)) {
				return { isError: true, content: [{ type: "text", text: "pass either `stage` or `stagePath`" }] };
			}
			const loaded = args.stagePath
				? await loadStage(args.stagePath)
				: {
						spec: parseStage(args.stage),
						baseDir: path.resolve(args.baseDir ?? "."),
						outDir: undefined,
						file: undefined,
					};
			const content = await stageResult(loaded.spec, {
				baseDir: loaded.baseDir,
				file: loaded.file,
				outDir: args.outDir ?? loaded.outDir,
				record: args.record,
				storageState: args.state,
				frameRate: args.fps,
				frames: args.frames,
				onProgress: (p) => progress(p * 0.95, `Rendering ${Math.round(p)}%`),
			});
			progress(100, "Done");
			return { content };
		},
	);

	server.registerTool(
		"rezoom",
		{
			title: "Tune zooms, idle trims, or keycap HUD without re-recording",
			description:
				"Re-derives zoomRegions, trimRegions, and keycap annotations from timeline.json in an existing output directory, optionally re-renders the MP4, and returns the updated contact sheet PNG.",
			inputSchema: z.object({
				outDir: z.string().describe("Output directory containing timeline.json."),
				maxDepth: z.number().int().min(1).max(6).optional().describe("Deepest automatic zoom tier (1=1.25x .. 6=5x)."),
				leadMs: z.number().optional().describe("Zoom-in lead time before cursor arrives (ms)."),
				holdMs: z.number().optional().describe("Hold zoom after action ends (ms)."),
				autoZoom: z.boolean().optional().describe("Enable/disable automatic zooms (false = manual scene.zoom() only)."),
				trimIdle: z.boolean().optional().describe("Enable/disable idle trimming."),
				ignoreFrames: z
					.boolean()
					.optional()
					.describe("Ignore raw screencast frame bursts when trimming idle (useful for WebGL/rAF apps)."),
				showKeys: z.boolean().optional().describe("Toggle floating keycap HUD for scene.press() shortcuts."),
				render: z.boolean().optional().default(true).describe("Re-render the MP4 and contact sheet (default true)."),
				quality: z.enum(["medium", "good", "source"]).optional().default("good"),
				fps: z.number().int().min(10).max(60).optional().default(30),
				frames: z.number().int().min(4).max(32).optional().default(12),
			}),
			annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
		},
		async (args, ctx) => {
			const progress = makeProgressNotifier(ctx as ProgressCtx);
			const dir = path.resolve(args.outDir);
			const zoom: Partial<ZoomOptions> = {};
			if (args.maxDepth !== undefined) zoom.maxDepth = args.maxDepth as Depth;
			if (args.leadMs !== undefined) zoom.leadMs = args.leadMs;
			if (args.holdMs !== undefined) zoom.holdMs = args.holdMs;
			if (args.autoZoom !== undefined) zoom.auto = args.autoZoom;
			const trimIdle =
				args.trimIdle === false
					? false
					: args.trimIdle || args.ignoreFrames !== undefined
						? { ...(args.ignoreFrames !== undefined ? { ignoreFrames: args.ignoreFrames } : {}) }
						: undefined;
			const look = args.showKeys !== undefined ? { showKeys: args.showKeys } : undefined;
			const res = rezoom(dir, { zoom, trimIdle, look });

			const summary: Record<string, unknown> = {
				scenario: res.timeline.scenario,
				outputDurationMs: res.timeline.outputDurationMs,
				zoomRegions: res.timeline.zoomRegions,
				trimRegions: res.timeline.trimRegions,
				speedRegions: res.timeline.speedRegions,
			};
			const content: ToolContent[] = [];
			if (args.render && fs.existsSync(path.join(dir, "stage.json"))) {
				const { spec, baseDir, file } = await loadStage(dir);
				const onProgress = (p: number) => progress(p * 0.9, `Rendering ${Math.round(p)}%`);
				content.push(
					...(await stageResult(
						spec,
						{ baseDir, file, outDir: dir, frameRate: args.fps, frames: args.frames, onProgress },
						summary,
					)),
				);
			} else if (args.render) {
				const rendered = await renderProject({
					projectPath: res.projectPath,
					frameRate: args.fps,
					quality: args.quality,
					cursor: res.timeline.options?.cursor,
					log: logStderr,
					onProgress: (p) => progress(p * 0.9, `Rendering ${Math.round(p)}%`),
				});
				summary.videoPath = rendered.outputPath;
				summary.renderMs = rendered.renderMs;
				if (rendered.audioMuxed) summary.audioMuxed = true;
				if (rendered.musicMuxed) summary.musicMuxed = true;
				if (rendered.vttPath) summary.vttPath = rendered.vttPath;
				if (rendered.warnings.length) summary.warnings = rendered.warnings;
				const sheet = await reviewSheet(rendered.outputPath, {
					outDir: dir,
					marks: res.marksPath,
					frames: args.frames,
					log: logStderr,
				});
				summary.sheetPath = sheet.sheet;
				if (sheet.summary) summary.framesheetSummary = sheet.summary;
				content.push({ type: "text", text: JSON.stringify(summary, null, 2) });
				const img = pngBlock(sheet.sheet);
				if (img) content.push(img);
			} else {
				content.push({ type: "text", text: JSON.stringify(summary, null, 2) });
			}
			progress(100, "Done");
			return { content };
		},
	);

	server.registerTool(
		"inspect_frame",
		{
			title: "Extract a full-resolution frame at a timestamp",
			description:
				"Extracts a single full-resolution PNG frame from a rendered MP4 (or demoreel output directory) at `seconds` and returns it inline — ideal for checking dense UI, small badges, or zoomed text that contact-sheet thumbnails shrink.",
			inputSchema: z.object({
				target: z.string().describe("Path to an MP4 file or a demoreel output directory."),
				seconds: z.number().min(0).describe("Timestamp in seconds."),
				outPath: z.string().optional().describe("Optional output PNG path (an existing file is replaced)."),
			}),
			annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
		},
		async ({ target, seconds, outPath }) => {
			const { videoPath } = resolveVideoTarget(target);
			const tmpDir = outPath ? null : fs.mkdtempSync(path.join(os.tmpdir(), "demoreel-frame-"));
			const tmp = tmpDir ? path.join(tmpDir, "frame.png") : null;
			try {
				const res = await extractFrame(videoPath, seconds, outPath ?? tmp ?? undefined);
				const content: ToolContent[] = [
					{
						type: "text",
						text: JSON.stringify(
							{ videoPath, seconds: res.seconds, duration: res.duration, ...(outPath ? { outPath: res.outPng } : {}) },
							null,
							2,
						),
					},
				];
				const img = pngBlock(res.outPng);
				if (img) content.push(img);
				return { content };
			} finally {
				if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
			}
		},
	);

	server.registerTool(
		"export_gif",
		{
			title: "Export a palette-optimised GIF",
			description:
				"Converts a rendered MP4 (or demoreel output directory) into a looping two-pass palette-optimised GIF suitable for READMEs and docs.",
			inputSchema: z.object({
				target: z.string().describe("Path to an MP4 file or a demoreel output directory."),
				outPath: z.string().optional().describe("Optional output GIF path (default: next to the MP4)."),
				width: z
					.number()
					.int()
					.min(0)
					.max(1920)
					.optional()
					.default(960)
					.describe("Output width in px (default 960; 0 = source)."),
				fps: z.number().int().min(1).max(30).optional().default(12).describe("Output frame rate (default 12)."),
			}),
			annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
		},
		async ({ target, outPath, width, fps }) => {
			const { videoPath } = resolveVideoTarget(target);
			const res = await exportGif(videoPath, outPath, { width, fps });
			return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
		},
	);

	return server;
}

/**
 * Keeps stdout for the protocol: returns a stream that writes to it, and sends every other write (scenario files run in
 * this process and may print) to stderr.
 */
function reserveStdout(): Writable {
	const write = process.stdout.write.bind(process.stdout);
	const protocolOut = new Writable({ write: (chunk, _encoding, done) => void write(chunk, done) });
	process.stdout.on("error", (err) => protocolOut.destroy(err));
	process.stdout.write = process.stderr.write.bind(process.stderr);
	// Bun's console does not go through process.stdout.write.
	console.log = console.info = console.debug = console.error;
	return protocolOut;
}

/** Starts the demoreel MCP server over stdio. */
export async function runMcpServer(): Promise<void> {
	const server = createMcpServer();
	const transport = new StdioServerTransport(process.stdin, reserveStdout());
	await server.connect(transport);
}
