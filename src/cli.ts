#!/usr/bin/env node
/** demoreel CLI. See `demoreel --help`. */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Page } from "playwright";
import {
	COMMANDS,
	gpuMode,
	helpText,
	parseArgs,
	parseJsonFlag,
	parseSize,
	type ParsedArgs,
	UsageError,
} from "./args.ts";
import { outputFiles, readTimeline, rezoom } from "./compose.ts";
import { checkFfmpeg, DemoreelError, detectGpu, launchChromium } from "./env.ts";
import { exportGif } from "./gif.ts";
import { initProject } from "./init.ts";
import { loadScenario } from "./load.ts";
import { MUSIC_PROVIDERS, type MusicConfig, type MusicProviderName, normalizeMusicConfig } from "./music.ts";
import { PACKAGE_ROOT, validateWallpaper } from "./openscreen.ts";
import { dryRunScenario, type RecordOptions, recordScenario, resolveStorageState, saveStorageState } from "./record.ts";
import { type RenderResult, renderProject, validateProject } from "./render.ts";
import { extractFrame, findFramesheet, reviewSheet } from "./sheet.ts";
import { loadStage, renderStage, type RenderStageOptions, type StageResult } from "./stage.ts";
import { parseStage, type ScenarioStage, scenarioStage, type StageSpec } from "./stage-spec.ts";
import type { ActionRecord } from "./types.ts";
import {
	formatDryRunVoiceSummary,
	formatVoiceSummary,
	VOICE_PROVIDERS,
	type VoiceConfig,
	type VoiceProviderName,
} from "./voice.ts";
import type { ZoomOptions } from "./zoom.ts";

const fmt = (ms: number) => `${(ms / 1000).toFixed(1)}s`;
const log = (msg: string) => console.error(msg);

function progressPrinter(enabled: boolean) {
	let last = -1;
	return (p: number) => {
		if (!enabled) return;
		const step = Math.floor(p / 10) * 10;
		if (step !== last) {
			last = step;
			if (process.stderr.isTTY) process.stderr.write(`\r  rendering ${step}%${step >= 100 ? "\n" : ""}`);
			else if (step % 25 === 0 || step >= 100) log(`  rendering ${step}%`);
		}
	};
}

function printRender(r: Omit<RenderResult, "bitrate" | "totalMs">) {
	const audioNote = r.audioMuxed ? (r.musicMuxed ? " + audio/music" : " + audio") : "";
	log(
		`  rendered ${r.width}x${r.height} ${(r.bytes / 1e6).toFixed(1)} MB in ${fmt(r.renderMs)} (${r.gpu ? "GPU" : "software"}, setup ${fmt(r.setupMs)})${audioNote} -> ${r.outputPath}`,
	);
	if (r.vttPath) log(`  subtitles: ${r.vttPath}`);
	if (r.warnings.length) log(`  warnings: ${r.warnings.join("; ")}`);
}

function musicFlagOverride(flags: ParsedArgs["flags"], base?: MusicConfig): MusicConfig | undefined {
	if (
		flags.music === undefined &&
		flags["music-provider"] === undefined &&
		flags["music-prompt"] === undefined &&
		!flags["no-music"]
	) {
		return undefined;
	}
	const m: MusicConfig = { ...base };
	if (flags["no-music"]) m.enabled = false;
	if (typeof flags.music === "string") {
		m.src = /^https?:\/\//i.test(flags.music) ? flags.music : path.resolve(flags.music);
		delete m.provider;
		delete m.prompt;
		m.enabled = true;
	}
	if (flags["music-provider"] !== undefined) {
		const p = String(flags["music-provider"]);
		if (!MUSIC_PROVIDERS.includes(p as MusicProviderName)) {
			throw new UsageError(`--music-provider must be ${MUSIC_PROVIDERS.join(", ")}`);
		}
		m.provider = p as MusicProviderName;
		delete m.src;
		m.enabled = true;
	}
	if (typeof flags["music-prompt"] === "string") {
		m.prompt = flags["music-prompt"];
		delete m.src;
		m.enabled = true;
	}
	return m;
}

function renderFlags(flags: ParsedArgs["flags"]) {
	const q = flags.quality as string | undefined;
	if (q && !["medium", "good", "source"].includes(q)) throw new UsageError("--quality must be medium, good or source");
	return {
		gpu: gpuMode(flags),
		frameRate: flags.fps === undefined ? 30 : Number(flags.fps),
		quality: q as "medium" | "good" | "source" | undefined,
		verbose: Boolean(flags.verbose),
	};
}

function formatActionLine(a: ActionRecord): string {
	const detail = a.label ? ` ${a.label}` : "";
	return `ok ${a.kind}${detail} ${fmt(Math.max(0, a.endMs - a.startMs))}`;
}

async function cmdRun({ positionals, flags }: ParsedArgs) {
	const file = path.resolve(positionals[0]);
	if (!fs.existsSync(file)) throw new DemoreelError(`scenario not found: ${file}`, "demoreel init   (scaffolds one)");
	const scenario = await loadScenario(file);
	const overrides: NonNullable<RecordOptions["overrides"]> = {};
	if (flags.viewport) overrides.viewport = parseSize(String(flags.viewport));
	if (flags.speed !== undefined) {
		const speed = Number(flags.speed);
		if (!Number.isFinite(speed) || speed <= 0) {
			throw new UsageError(`--speed must be a positive number (got ${flags.speed})`);
		}
		overrides.pacing = { ...scenario.pacing, speed };
	}
	if (flags["trim-idle"] !== undefined) overrides.trimIdle = Boolean(flags["trim-idle"]) && (scenario.trimIdle || true);
	if (flags["voice-provider"] !== undefined || flags.voice !== undefined || flags["no-voice"]) {
		const voice: VoiceConfig = { ...scenario.voice };
		if (flags["voice-provider"] !== undefined) {
			const p = String(flags["voice-provider"]);
			if (!VOICE_PROVIDERS.includes(p as VoiceProviderName)) {
				throw new UsageError(`--voice-provider must be ${VOICE_PROVIDERS.join(", ")}`);
			}
			voice.provider = p as VoiceProviderName;
		}
		if (flags["no-voice"]) voice.enabled = false;
		if (typeof flags.voice === "string") voice.voice = flags.voice;
		overrides.voice = voice;
	}
	const musicOverride = musicFlagOverride(flags, normalizeMusicConfig(scenario.music));
	if (musicOverride) overrides.music = musicOverride;
	const stage = flags.stage === false ? false : scenario.stage || flags.stage;
	const wallpaperError = stage ? null : validateWallpaper(scenario.look?.wallpaper); // a stage shows no wallpaper
	if (wallpaperError && flags.render !== false) throw new DemoreelError(wallpaperError);
	if (wallpaperError) log(`warning: ${wallpaperError}`);
	const storageState = flags.state ? String(flags.state) : undefined;
	if (flags["dry-run"]) {
		const res = await dryRunScenario(scenario, {
			scenarioFile: file,
			overrides,
			storageState,
			headed: Boolean(flags.headed),
		});
		for (const a of res.actions) console.log(formatActionLine(a));
		if (res.voiceCues.length) {
			console.log(formatDryRunVoiceSummary(res.voiceCues));
		}
		if (!res.ok && res.error) {
			log(`FAIL action #${res.error.actionIndex}: ${res.error.message}`);
			process.exitCode = 1;
			return;
		}
		log(`dry-run "${scenario.name}": ${res.actions.length} actions ok (${fmt(res.durationMs)})`);
		return;
	}
	const out = path.resolve(String(flags.out ?? path.join("out", scenario.name)));
	log(`recording "${scenario.name}" -> ${out}`);
	const rec = await recordScenario(scenario, {
		outDir: out,
		scenarioFile: file,
		overrides,
		storageState,
		headed: Boolean(flags.headed),
		log,
	});
	const { result, timeline } = rec;
	log(
		`  recorded ${fmt(result.durationMs)}, ${result.frameCount} frames @ ${result.frameSize.width}x${result.frameSize.height}, ` +
			`${result.samples.length} cursor samples, ${result.actions.length} actions, ${timeline.zoomRegions.length} zoom regions` +
			(timeline.trimRegions.length
				? `, ${timeline.trimRegions.length} idle cuts (-> ${fmt(timeline.outputDurationMs)})`
				: ""),
	);
	const v = await validateProject(rec.projectPath);
	log(
		`  OpenScreen validateProjectData: ${v.valid}${v.changedByNormalize.length ? `; normalised: ${v.changedByNormalize.join(", ")}` : ""}`,
	);
	log(`  project:  ${rec.projectPath}`);
	log(`  timeline: ${rec.timelinePath}`);
	log(`  marks:    ${rec.marksPath}`);
	if (flags.render === false) return;
	const baseMusic = normalizeMusicConfig(scenario.music);
	const resolvedScenarioMusic =
		baseMusic?.src && !/^https?:\/\//i.test(baseMusic.src) && !path.isAbsolute(baseMusic.src)
			? { ...baseMusic, src: path.resolve(path.dirname(file), baseMusic.src) }
			: baseMusic;
	const effectiveMusic = musicOverride ?? resolvedScenarioMusic;
	if (stage) {
		const spec = scenarioStage(scenario.name, stage === true ? true : (stage as ScenarioStage));
		if (flags.quality === "medium") spec.size ??= { width: 1280, height: 720 };
		await stageAndReview(
			spec,
			{ baseDir: out, outDir: out, ...(effectiveMusic ? { music: effectiveMusic } : {}) },
			flags,
		);
		return;
	}
	fs.rmSync(path.join(out, "stage.json"), { force: true }); // of an earlier run with a stage
	const mp4 = path.join(out, `${scenario.name}.mp4`);
	const r = await renderProject({
		projectPath: rec.projectPath,
		outputPath: mp4,
		cursor: scenario.cursor,
		...(effectiveMusic ? { music: effectiveMusic } : {}),
		...renderFlags(flags),
		log,
		onProgress: progressPrinter(true),
	});
	printRender(r);
	if (flags.gif) {
		const g = await exportGif(mp4);
		log(`  gif:      ${g.outputPath} (${(g.bytes / 1e6).toFixed(1)} MB, ${g.width}px @ ${g.fps}fps)`);
	}
	if (flags.sheet === false) return;
	const sheet = await reviewSheet(mp4, {
		outDir: out,
		marks: rec.marksPath,
		frames: flags.frames as number | undefined,
		framesheet: flags.framesheet === "off" ? "off" : "auto",
		log,
	});
	log(`  contact sheet (${sheet.tool}): ${sheet.sheet}`);
	if (sheet.summary) console.log(sheet.summary);
	if (timeline.voiceCues?.length) {
		console.log(
			formatVoiceSummary(timeline.voiceCues, timeline.outputDurationMs, timeline.trimRegions, timeline.speedRegions),
		);
	}
}

/** Renders a stage, then GIF and contact sheet as asked. */
async function stageAndReview(
	spec: StageSpec,
	opts: RenderStageOptions,
	flags: ParsedArgs["flags"],
): Promise<StageResult> {
	const { gpu, frameRate, verbose } = renderFlags(flags);
	const r = await renderStage(spec, { gpu, frameRate, verbose, log, onProgress: progressPrinter(true), ...opts });
	printRender(r);
	log(`  stage:    ${r.stagePath}`);
	if (flags.gif) {
		const g = await exportGif(r.outputPath);
		log(`  gif:      ${g.outputPath} (${(g.bytes / 1e6).toFixed(1)} MB, ${g.width}px @ ${g.fps}fps)`);
	}
	if (flags.sheet === false) return r;
	const sheet = await reviewSheet(r.outputPath, {
		outDir: r.outDir,
		marks: r.marksPath,
		frames: flags.frames as number | undefined,
		framesheet: flags.framesheet === "off" ? "off" : "auto",
		log,
	});
	log(`  contact sheet (${sheet.tool}): ${sheet.sheet}`);
	if (sheet.summary) console.log(sheet.summary);
	return r;
}

async function cmdStage({ positionals, flags }: ParsedArgs) {
	const { spec, baseDir, outDir, file } = await loadStage(positionals[0]);
	const ids = Object.keys(spec.screens);
	if (flags.frame !== undefined) {
		if (ids.length > 1)
			throw new UsageError("--frame is for a single screen; set `frame` per screen in the stage file");
		spec.screens[ids[0]].frame = String(flags.frame) as StageSpec["screens"][string]["frame"];
	}
	if (flags.background !== undefined) spec.background = String(flags.background);
	if (flags.size !== undefined) spec.size = parseSize(String(flags.size));
	const r = await stageAndReview(
		parseStage(spec, "stage options"),
		{
			baseDir,
			file,
			outDir: flags.out ? path.resolve(String(flags.out)) : outDir,
			record: flags.record !== false,
			storageState: flags.state ? String(flags.state) : undefined,
			...(flags.music === false ? { music: { enabled: false } } : {}),
		},
		flags,
	);
	console.log(r.outputPath);
}

async function cmdRender({ positionals, flags }: ParsedArgs) {
	const projectPath = path.resolve(positionals[0]);
	const music = musicFlagOverride(flags);
	const r = await renderProject({
		projectPath,
		outputPath: flags.out ? path.resolve(String(flags.out)) : undefined,
		...(music ? { music } : {}),
		...renderFlags(flags),
		log,
		onProgress: progressPrinter(true),
	});
	printRender(r);
	console.log(r.outputPath);
}

async function cmdRezoom({ positionals, flags }: ParsedArgs) {
	const dir = path.resolve(positionals[0]);
	const zoom = parseJsonFlag("options", flags.options) as Partial<ZoomOptions>;
	if (flags["max-depth"] !== undefined) zoom.maxDepth = Number(flags["max-depth"]) as ZoomOptions["maxDepth"];
	if (flags.lead !== undefined) zoom.leadMs = Number(flags.lead);
	if (flags.hold !== undefined) zoom.holdMs = Number(flags.hold);
	if (flags["auto-zoom"] !== undefined) zoom.auto = Boolean(flags["auto-zoom"]);
	const idle = parseJsonFlag("idle-options", flags["idle-options"]);
	const trimIdle =
		flags["trim-idle"] === false ? false : flags["trim-idle"] || Object.keys(idle).length ? { ...idle } : undefined;
	const look = flags["show-keys"] !== undefined ? { showKeys: Boolean(flags["show-keys"]) } : undefined;
	const res = rezoom(dir, { zoom, trimIdle, look });
	const t = res.timeline;
	log(
		`rezoomed ${t.scenario}: ${t.zoomRegions.length} zoom regions, ${t.trimRegions.length} trims, ${t.speedRegions.length} speed regions; output ${fmt(t.outputDurationMs)}`,
	);
	console.log(
		JSON.stringify({ zoomRegions: t.zoomRegions, trimRegions: t.trimRegions, speedRegions: t.speedRegions }, null, 1),
	);
	if (flags.render && fs.existsSync(path.join(dir, "stage.json"))) {
		const { spec, baseDir, file } = await loadStage(dir);
		await stageAndReview(spec, { baseDir, file, outDir: dir }, { ...flags, sheet: false });
	} else if (flags.render) {
		const r = await renderProject({
			projectPath: res.projectPath,
			cursor: t.options?.cursor,
			...renderFlags(flags),
			log,
			onProgress: progressPrinter(true),
		});
		printRender(r);
	}
}

async function cmdValidate({ positionals, flags }: ParsedArgs) {
	const v = await validateProject(path.resolve(positionals[0]));
	if (flags.json) console.log(JSON.stringify(v, null, 2));
	else {
		console.log(`valid: ${v.valid}`);
		if (v.renderErrors) console.log(`demoreel cannot render it: ${v.renderErrors.join("; ")}`);
		if (v.valid)
			console.log(
				`changed by normalizeProjectEditor: ${v.changedByNormalize.length ? v.changedByNormalize.join(", ") : "(nothing)"}`,
			);
		if (v.valid) console.log(`media: ${JSON.stringify(v.media)}`);
	}
	if (!v.valid) process.exitCode = 1;
}

async function cmdSheet({ positionals, flags }: ParsedArgs) {
	let target = path.resolve(positionals[0]);
	let marks = flags.marks ? path.resolve(String(flags.marks)) : undefined;
	if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
		const files = outputFiles(target);
		marks ??= files.marks;
		target = files.video;
	}
	if (!fs.existsSync(target))
		throw new DemoreelError(`video not found: ${target}`, "render it first: demoreel render <project>");
	marks ??= path.join(path.dirname(target), "marks.json");
	const sheet = await reviewSheet(target, {
		outDir: flags.out ? path.resolve(String(flags.out)) : path.dirname(target),
		marks,
		frames: flags.frames as number | undefined,
		framesheet: flags.framesheet === "off" ? "off" : "auto",
		log,
	});
	if (sheet.summary) console.log(sheet.summary);
	const tlDir = path.dirname(target);
	if (fs.existsSync(path.join(tlDir, "timeline.json"))) {
		const tl = readTimeline(tlDir);
		if (tl.voiceCues?.length) {
			console.log(formatVoiceSummary(tl.voiceCues, tl.outputDurationMs, tl.trimRegions, tl.speedRegions));
		}
	}
	log(`contact sheet (${sheet.tool}): ${sheet.sheet}`);
	console.log(sheet.sheet);
	if (sheet.report) console.log(sheet.report);
}

async function cmdGif({ positionals, flags }: ParsedArgs) {
	let target = path.resolve(positionals[0]);
	if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
		target = outputFiles(target).video;
	}
	if (!fs.existsSync(target))
		throw new DemoreelError(`video not found: ${target}`, "render it first: demoreel render <project>");
	const g = await exportGif(target, flags.out ? path.resolve(String(flags.out)) : undefined, {
		fps: flags.fps !== undefined ? Number(flags.fps) : undefined,
		width: flags.width !== undefined ? Number(flags.width) : undefined,
	});
	log(`gif: ${g.outputPath} (${(g.bytes / 1e6).toFixed(1)} MB, ${g.width || "source"}px @ ${g.fps}fps)`);
	console.log(g.outputPath);
}

async function cmdFrame({ positionals, flags }: ParsedArgs) {
	let target = path.resolve(positionals[0]);
	if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
		target = outputFiles(target).video;
	}
	if (!fs.existsSync(target))
		throw new DemoreelError(`video not found: ${target}`, "render it first: demoreel render <project>");
	const seconds = Number(positionals[1]);
	if (!Number.isFinite(seconds) || seconds < 0)
		throw new UsageError(`invalid timestamp: ${positionals[1]} (expected seconds >= 0)`);
	const f = await extractFrame(target, seconds, flags.out ? path.resolve(String(flags.out)) : undefined);
	log(`frame @ ${f.seconds.toFixed(2)}s / ${f.duration.toFixed(2)}s -> ${f.outPng}`);
	console.log(f.outPng);
}

async function cmdMcp() {
	const { runMcpServer } = await import("./mcp.ts");
	await runMcpServer();
}

async function cmdLogin({ positionals, flags }: ParsedArgs) {
	const url = positionals[0];
	const statePath = path.resolve(String(flags.state ?? path.join(".demoreel", "auth.json")));
	const viewport = flags.viewport ? parseSize(String(flags.viewport)) : { width: 1280, height: 800 };
	const browser = await launchChromium({ headless: false });
	let context: Awaited<ReturnType<typeof browser.newContext>> | null = null;
	let timer: ReturnType<typeof setInterval> | null = null;
	try {
		context = await browser.newContext({ viewport });
		const page = await context.newPage();
		await page.goto(url);
		log("sign in, then close the window");

		let lastState: Awaited<ReturnType<typeof context.storageState>> | null = null;
		let inFlight = false;
		const capture = () => {
			if (!context || inFlight) return;
			inFlight = true;
			context
				.storageState()
				.then((s) => {
					lastState = s;
				})
				.catch(() => {})
				.finally(() => {
					inFlight = false;
				});
		};

		const closed = new Promise<void>((resolve) => {
			const finish = () => resolve();
			const watchPage = (p: Page) => {
				p.on("load", capture);
				p.on("framenavigated", capture);
				p.on("close", () => {
					if (context && context.pages().every((other) => other.isClosed())) finish();
				});
			};
			watchPage(page);
			context!.on("page", watchPage);
			context!.on("close", finish);
			browser.on("disconnected", finish);
		});

		capture();
		timer = setInterval(capture, 1500);
		timer.unref?.();
		await closed;
		clearInterval(timer);
		timer = null;

		const state = await context.storageState().catch((e: Error) => {
			if (lastState) return lastState;
			throw new DemoreelError(`could not save login state before browser closed: ${e.message}`);
		});
		saveStorageState(statePath, state);
		log(`saved login state: ${statePath}`);
		log("add .demoreel/ to .gitignore (it holds session cookies)");
	} finally {
		if (timer) clearInterval(timer);
		await context?.close().catch(() => {});
		await browser.close().catch(() => {});
	}
}

async function capturePageInspect(
	page: Page,
	screenshotPath: string | undefined,
): Promise<{ snapshot?: string; screenshotSaved: boolean; error?: string }> {
	let snapshot: string | undefined;
	let screenshotSaved = false;
	const errors: string[] = [];
	try {
		snapshot = await page.locator("body").ariaSnapshot();
	} catch (e) {
		errors.push(`aria snapshot failed: ${e instanceof Error ? e.message : String(e)}`);
	}
	if (screenshotPath) {
		try {
			fs.mkdirSync(path.dirname(screenshotPath), { recursive: true });
			await page.screenshot({ path: screenshotPath });
			screenshotSaved = true;
		} catch (e) {
			errors.push(`screenshot failed: ${e instanceof Error ? e.message : String(e)}`);
		}
	}
	return { snapshot, screenshotSaved, error: errors.length ? errors.join("; ") : undefined };
}

async function cmdInspect({ positionals, flags }: ParsedArgs) {
	const target = positionals[0];
	const screenshotPath = flags.screenshot ? path.resolve(String(flags.screenshot)) : undefined;
	const stateFlag = flags.state ? String(flags.state) : undefined;
	const headed = Boolean(flags.headed);

	if (/^(https?|file):\/\//i.test(target)) {
		const storageState = resolveStorageState(stateFlag);
		const viewport = flags.viewport ? parseSize(String(flags.viewport)) : { width: 1280, height: 800 };
		const browser = await launchChromium({ headless: !headed });
		try {
			const context = await browser.newContext({
				viewport,
				deviceScaleFactor: 1,
				...(storageState ? { storageState } : {}),
			});
			const page = await context.newPage();
			await page.goto(target, { waitUntil: "load" });
			const cap = await capturePageInspect(page, screenshotPath);
			if (cap.snapshot !== undefined) console.log(cap.snapshot);
			if (cap.screenshotSaved && screenshotPath) log(`screenshot: ${screenshotPath}`);
			if (cap.error) {
				log(`warning: ${cap.error}`);
				if (cap.snapshot === undefined) process.exitCode = 1;
			}
		} finally {
			await browser.close().catch(() => {});
		}
		return;
	}

	const file = path.resolve(target);
	if (!fs.existsSync(file)) throw new DemoreelError(`scenario not found: ${file}`, "demoreel init   (scaffolds one)");
	const scenario = await loadScenario(file);
	const overrides: NonNullable<RecordOptions["overrides"]> = {};
	if (flags.viewport) overrides.viewport = parseSize(String(flags.viewport));
	let cap: { snapshot?: string; screenshotSaved: boolean; error?: string } = { screenshotSaved: false };
	const res = await dryRunScenario(scenario, {
		scenarioFile: file,
		overrides,
		storageState: stateFlag,
		headed,
		atEnd: async (page) => {
			cap = await capturePageInspect(page, screenshotPath);
		},
	});
	if (!res.ok && res.error) {
		log(`FAIL action #${res.error.actionIndex}: ${res.error.message}`);
	} else {
		log(`dry-run "${scenario.name}": ${res.actions.length} actions ok (${fmt(res.durationMs)})`);
	}
	if (cap.screenshotSaved && screenshotPath) log(`screenshot: ${screenshotPath}`);
	if (cap.error) log(`warning: ${cap.error}`);
	if (cap.snapshot !== undefined) console.log(cap.snapshot);
	if (!res.ok) process.exitCode = 1;
}

function cmdInit({ positionals, flags }: ParsedArgs) {
	const written = initProject({
		dir: positionals[0] ?? ".",
		name: flags.name as string | undefined,
		url: flags.url as string | undefined,
		js: Boolean(flags.js),
		force: Boolean(flags.force),
	});
	for (const f of written) log(`wrote ${path.relative(process.cwd(), f) || f}`);
	const scenario = path.relative(process.cwd(), written[0]);
	log(`\nnext:\n  npm install -D @phil65/demoreel playwright   # if not installed yet\n  npx demoreel run ${scenario}`);
}

async function cmdDoctor() {
	let ok = true;
	const check = async (name: string, fn: () => Promise<string> | string) => {
		try {
			log(`  ok    ${name}: ${await fn()}`);
		} catch (e) {
			ok = false;
			log(`  FAIL  ${name}: ${(e as Error).message}`);
		}
	};
	log(
		`demoreel ${version()} on ${process.versions.bun ? `bun ${process.versions.bun}` : `node ${process.version}`} (${process.platform})`,
	);
	await check("chromium", async () => {
		const b = await launchChromium();
		const v = b.version();
		await b.close();
		return v;
	});
	await check("ffmpeg", () => {
		checkFfmpeg();
		return "found, with libx264";
	});
	await check("gpu", async () => {
		const g = await detectGpu();
		if (!g.h264) throw new DemoreelError("WebCodecs H.264 encoding unavailable", "npx playwright install chromium");
		return `${g.gpu ? "hardware" : "software only (renders will be slow)"}: ${g.renderer}`;
	});
	const fsCmd = findFramesheet();
	log(
		`  ${fsCmd ? "ok  " : "info"}  framesheet: ${fsCmd ? `${fsCmd.cmd} ${fsCmd.args.join(" ")}`.trim() : "not found (sheets fall back to ffmpeg; `uv tool install framesheet` or `npm i -D framesheet`)"}`,
	);
	if (!ok) process.exitCode = 1;
}

function version(): string {
	try {
		return JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, "package.json"), "utf8")).version;
	} catch {
		return "unknown";
	}
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
	let args: ParsedArgs;
	try {
		args = parseArgs(argv);
	} catch (e) {
		if (e instanceof UsageError) {
			log(`error: ${e.message}`);
			process.exitCode = 2;
			return;
		}
		throw e;
	}
	if (args.version) return void console.log(version());
	if (args.help || !args.command) {
		console.log(helpText(args.command));
		return;
	}
	const handlers: Record<keyof typeof COMMANDS, (a: ParsedArgs) => unknown> = {
		run: cmdRun,
		render: cmdRender,
		stage: cmdStage,
		rezoom: cmdRezoom,
		validate: cmdValidate,
		sheet: cmdSheet,
		gif: cmdGif,
		frame: cmdFrame,
		mcp: cmdMcp,
		inspect: cmdInspect,
		login: cmdLogin,
		init: cmdInit,
		doctor: cmdDoctor,
	};
	try {
		await handlers[args.command](args);
	} catch (e) {
		if (e instanceof DemoreelError || e instanceof UsageError) {
			log(`error: ${e.message}`);
			process.exitCode = e instanceof UsageError ? 2 : 1;
			return;
		}
		throw e;
	}
}

const isMain = (() => {
	const entry = process.argv[1];
	if (!entry) return false;
	try {
		return fs.realpathSync(entry) === fs.realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
})();

if (isMain) {
	main().catch((e) => {
		console.error(e);
		process.exit(1);
	});
}
