/** Runs a scenario in headless Chromium, records it and writes the OpenScreen project. */
import fs from "node:fs";
import path from "node:path";
import type { Browser, BrowserContext, Page } from "playwright";
import { type ComposeResult, compose } from "./compose.ts";
import { checkFfmpeg, DemoreelError, launchChromium } from "./env.ts";
import type { IdleOptions } from "./idle.ts";
import { type MusicInput, normalizeMusicConfig } from "./music.ts";
import { type LookOptions, resolveImageDataUrl } from "./project.ts";
import { ScreencastRecorder } from "./recorder.ts";
import type { CursorStyle } from "./render.ts";
import { FILE_STEM, type ScenarioStage } from "./stage-spec.ts";
import { addRedactRule, type ClickRippleOptions, type PacingOptions, Scene, type SceneClock } from "./scene.ts";
import { type StaticServer, serveStatic } from "./server.ts";
import type { ActionRecord, RecordingResult, Viewport, VoiceCue } from "./types.ts";
import type { VoiceConfig } from "./voice.ts";
import type { ZoomOptions } from "./zoom.ts";

export interface ScenarioContext {
	/** URL of the scenario's `serve` directory ("" if none). */
	baseUrl: string;
}

export interface Scenario {
	/** Output file stem (`<name>.openscreen`, `<name>.mp4`). */
	name: string;
	/** Browser viewport == recorded frame size in px (default 1920x1080). */
	viewport?: Viewport;
	/**
	 * Enlarge the page with CSS `zoom` on <html> (1.5 => a 1920x1080 recording lays out like a
	 * 1280x720 page at 1.5x). Chromium's screencast ignores deviceScaleFactor (frames are in DIP),
	 * so this is the only way to get "retina" pixels. Media queries still see the full viewport,
	 * so only use it for pages whose layout you control.
	 */
	cssZoom?: number;
	/** Static directory (relative to the scenario file) served at `ctx.baseUrl`. */
	serve?: string;
	/** Saved Playwright storageState JSON file (relative to the scenario file, like `serve`). */
	storageState?: string;
	colorScheme?: "light" | "dark";
	/** Seed for the cursor-path jitter (same seed => same motion). */
	seed?: number;
	pacing?: Partial<PacingOptions>;
	zoom?: Partial<ZoomOptions>;
	look?: Partial<LookOptions>;
	/** Optional OpenScreen cursor styling (size, clickBounce, smoothing, motionBlur, show). */
	cursor?: CursorStyle;
	/** Draw an expanding translucent ring at each click (default false). */
	clickRipple?: boolean | ClickRippleOptions;
	/** Cut (or speed up) idle stretches with OpenScreen trim/speed regions. */
	trimIdle?: boolean | Partial<IdleOptions>;
	/** Voiceover TTS configuration for `scene.say()` (defaults to free Microsoft Edge TTS). */
	voice?: VoiceConfig;
	/** Background music bed: local path, HTTP(S) URL, or AI-generated config (ElevenLabs Music / Google Lyria). */
	music?: MusicInput;
	/**
	 * CSS selectors to blur via an init-script stylesheet *before* first paint (guaranteed blurred
	 * from frame 0 and across navigations/scrolls/zooms — ideal for API keys, emails, or tokens).
	 */
	redact?: string[];
	/**
	 * Show the recording on a device in 3D space, filmed by a moving camera (`true`: a laptop in a
	 * dark studio, the camera follows the actions). For several screens use `defineStage()`.
	 */
	stage?: boolean | ScenarioStage;
	run(scene: Scene, ctx: ScenarioContext): Promise<void>;
}

/** Identity helper that gives scenario files type checking and editor completion. */
export function defineScenario(s: Scenario): Scenario {
	return s;
}

export interface RecordOptions {
	/** Output directory (default: out/<name>). */
	outDir?: string;
	/** Path of the scenario file; `serve` and `storageState` are resolved relative to it (default: cwd). */
	scenarioFile?: string;
	/** Override scenario fields (e.g. from CLI flags). */
	overrides?: Partial<Omit<Scenario, "run" | "name">>;
	/** Override `scenario.storageState` (resolved relative to cwd). */
	storageState?: string;
	/** Show the browser while recording (debugging; the recording then includes OS chrome timing). */
	headed?: boolean;
	log?: (msg: string) => void;
}

export interface RecordResult extends ComposeResult {
	result: RecordingResult;
	outDir: string;
	zoomRegions: ComposeResult["timeline"]["zoomRegions"];
}

export interface DryRunError {
	message: string;
	/** Index of the failing step: the number of actions that completed before it. */
	actionIndex: number;
}

export interface DryRunOptions {
	/** Path of the scenario file; `serve` and `storageState` are resolved relative to it (default: cwd). */
	scenarioFile?: string;
	/** Override scenario fields (e.g. from CLI flags). */
	overrides?: Partial<Omit<Scenario, "run" | "name">>;
	/** Override `scenario.storageState` (resolved relative to cwd). */
	storageState?: string;
	/** Show the browser while running. */
	headed?: boolean;
	/** Called with the Playwright page at the end of the run (both on success and failure), before closing the browser. */
	atEnd?: (page: Page) => Promise<void> | void;
	/** Called on failure with the error and page, before `atEnd` and before closing the browser. */
	onFailure?: (err: DryRunError, page: Page) => Promise<void> | void;
}

export interface DryRunResult {
	ok: boolean;
	actions: ActionRecord[];
	voiceCues: VoiceCue[];
	durationMs: number;
	error?: DryRunError;
}

/** Resolves a Playwright storageState file path and throws a clear DemoreelError if missing. */
export function resolveStorageState(statePath: string | undefined, baseDir = process.cwd()): string | undefined {
	if (!statePath) return undefined;
	const resolved = path.resolve(baseDir, statePath);
	if (!fs.existsSync(resolved)) {
		throw new DemoreelError(`storageState file not found: ${resolved}`, `demoreel login <url> --state ${statePath}`);
	}
	return resolved;
}

/** Writes a login state that only the current user can read: its cookies are as good as the password. */
export function saveStorageState(file: string, state: unknown): void {
	fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
	if (fs.existsSync(file)) fs.chmodSync(file, 0o600);
	fs.writeFileSync(file, JSON.stringify(state, null, 2), { mode: 0o600 });
}

interface SessionOptions {
	scenarioFile?: string;
	overrides?: Partial<Omit<Scenario, "run" | "name">>;
	storageState?: string;
	headed?: boolean;
}

interface ScenarioSession {
	scenario: Scenario;
	viewport: Viewport;
	browser: Browser;
	context: BrowserContext;
	page: Page;
	baseUrl: string;
	close(): Promise<void>;
}

function mergeScenario(input: Scenario, overrides?: Partial<Omit<Scenario, "run" | "name">>): Scenario {
	if (input.name && !FILE_STEM.test(input.name)) {
		throw new DemoreelError(
			`scenario name "${input.name}" is not a plain file name`,
			"it names the output files; for another directory use --out",
		);
	}
	const voice = input.voice || overrides?.voice ? { ...input.voice, ...overrides?.voice } : undefined;
	const scenario: Scenario = { ...input, ...overrides, ...(voice ? { voice } : {}) };
	if (!scenario.name || typeof scenario.run !== "function") {
		throw new Error("a scenario needs a `name` and an async `run(scene, ctx)` (use defineScenario)");
	}
	const speed = scenario.pacing?.speed;
	if (speed !== undefined && (!Number.isFinite(speed) || speed <= 0)) {
		throw new DemoreelError(`pacing.speed must be a positive number (got ${speed})`);
	}
	return scenario;
}

/** Shared Chromium context + static server setup for both recording and dry runs. */
async function openScenarioSession(input: Scenario, opts: SessionOptions): Promise<ScenarioSession> {
	const scenario = mergeScenario(input, opts.overrides);
	const baseDir = opts.scenarioFile ? path.dirname(path.resolve(opts.scenarioFile)) : process.cwd();
	const storageState = opts.storageState
		? resolveStorageState(opts.storageState, process.cwd())
		: resolveStorageState(scenario.storageState, baseDir);

	let server: StaticServer | null = null;
	if (scenario.serve) {
		const dir = path.resolve(baseDir, scenario.serve);
		if (!fs.existsSync(dir)) throw new Error(`scenario.serve: ${dir} does not exist`);
		server = await serveStatic(dir);
	}
	const viewport = scenario.viewport ?? { width: 1920, height: 1080 };
	let browser: Browser | null = null;
	try {
		browser = await launchChromium({ headless: !opts.headed });
		const context = await browser.newContext({
			viewport,
			deviceScaleFactor: 1,
			colorScheme: scenario.colorScheme ?? "light",
			...(server ? { baseURL: server.url } : {}),
			...(storageState ? { storageState } : {}),
		});
		if (scenario.cssZoom && scenario.cssZoom !== 1) {
			await context.addInitScript((z) => {
				try {
					if (window !== window.top) return;
				} catch {
					return;
				}
				const apply = () => document.documentElement?.style.setProperty("zoom", String(z), "important");
				apply();
				new MutationObserver(apply).observe(document, { childList: true });
				document.addEventListener("DOMContentLoaded", apply);
			}, scenario.cssZoom);
		}
		if (scenario.redact && scenario.redact.length > 0) {
			await context.addInitScript(addRedactRule, {
				id: "demoreel-redact-style",
				css: `${scenario.redact.join(", ")} { filter: blur(9px) !important; user-select: none !important; }`,
			});
		}
		const page = await context.newPage();
		const close = async () => {
			await browser?.close().catch(() => {});
			await server?.close();
		};
		return { scenario, viewport, browser, context, page, baseUrl: server?.url ?? "", close };
	} catch (e) {
		await browser?.close().catch(() => {});
		await server?.close();
		throw e;
	}
}

export async function recordScenario(input: Scenario, opts: RecordOptions = {}): Promise<RecordResult> {
	const scenario = mergeScenario(input, opts.overrides);
	checkFfmpeg();
	const outDir = path.resolve(opts.outDir ?? path.join("out", scenario.name));
	const timings: Record<string, number> = {};
	const t0 = Date.now();
	const session = await openScenarioSession(input, opts);
	const framesDir = path.join(outDir, ".frames");
	fs.mkdirSync(outDir, { recursive: true });
	fs.rmSync(framesDir, { recursive: true, force: true });

	let recorder: ScreencastRecorder | null = null;
	let scene: Scene;
	let durationMs: number;
	let frameCount: number;
	let frameTimes: number[];
	let frameSize: Viewport;
	const videoPath = path.join(outDir, "recording.mp4");
	const onSignal = (sig: NodeJS.Signals) => {
		try {
			fs.rmSync(framesDir, { recursive: true, force: true });
		} catch {
			// best effort
		}
		process.off(sig, onSignal);
		// Other listeners (Playwright's while the browser runs, the application's) got this signal too and
		// decide what happens; without one, ours only replaced the default, which is to end the process.
		if (process.listenerCount(sig) === 0) process.kill(process.pid, sig);
	};
	// First in line, so that `once` listeners are still counted.
	process.prependListener("SIGINT", onSignal);
	process.prependListener("SIGTERM", onSignal);
	try {
		scene = new Scene(
			session.page,
			session.viewport,
			async () => {
				recorder = new ScreencastRecorder(session.page, framesDir, {
					maxWidth: session.viewport.width,
					maxHeight: session.viewport.height,
				});
				await recorder.start();
				return recorder;
			},
			{
				seed: session.scenario.seed,
				pacing: session.scenario.pacing,
				clickRipple: session.scenario.clickRipple,
				voice: session.scenario.voice,
				voiceOutDir: path.join(outDir, "voice"),
			},
		);
		const tRun = Date.now();
		await session.scenario.run(scene, { baseUrl: session.baseUrl });
		// Hold the last frame so the final zoom-out, captions, highlights, arrows, images and voice cues finish.
		const overlays = scene.actions.filter((a) => ["highlight", "arrow", "image", "zoom"].includes(a.kind));
		const lastCaptionEnd = Math.max(0, ...scene.captions.map((c) => c.endMs), ...overlays.map((a) => a.endMs));
		const lastVoiceEnd = Math.max(0, ...scene.voiceCues.map((c) => c.endMs));
		const restMs = Math.max(lastCaptionEnd, lastVoiceEnd) - scene.now() + 300;
		await scene.pause(Math.max(900, restMs * scene.pacing.speed)); // pause() divides by the speed
		timings.scenarioMs = Date.now() - tRun;

		const rec = recorder as ScreencastRecorder | null;
		if (!rec) {
			throw new Error("scenario never started recording (call scene.goto first)");
		}
		({ durationMs, frameCount } = await rec.stop());
		await session.close();

		const tEnc = Date.now();
		await rec.encode(videoPath, 30);
		timings.encodeMs = Date.now() - tEnc;
		frameTimes = rec.frameTimes;
		frameSize = rec.frameSize;
		timings.recordTotalMs = Date.now() - t0;
	} finally {
		process.off("SIGINT", onSignal);
		process.off("SIGTERM", onSignal);
		// The browser first: after a failure, stop() then only waits for the frames being written, not for the page.
		await session.close().catch(() => {});
		await (recorder as ScreencastRecorder | null)?.stop().catch(() => {});
		fs.rmSync(framesDir, { recursive: true, force: true });
	}

	const baseDir = opts.scenarioFile ? path.dirname(path.resolve(opts.scenarioFile)) : process.cwd();
	const composed = compose({
		name: session.scenario.name,
		outDir,
		baseDir,
		videoPath,
		durationMs,
		frameCount,
		viewport: session.viewport,
		frameSize,
		actions: scene.actions,
		captions: scene.captions,
		blurs: scene.blurs,
		arrows: scene.arrows,
		images: scene.images,
		voiceCues: scene.voiceCues,
		samples: scene.samples,
		frameTimes,
		timings,
		zoom: session.scenario.zoom,
		look: session.scenario.look,
		trimIdle: session.scenario.trimIdle,
		cursor: session.scenario.cursor,
		voice: session.scenario.voice,
		music: session.scenario.music,
		stage: Boolean(session.scenario.stage),
	});
	const result: RecordingResult = {
		videoPath,
		durationMs,
		frameSize,
		viewport: session.viewport,
		samples: scene.samples,
		actions: scene.actions,
		captions: scene.captions,
		...(scene.blurs.length ? { blurs: scene.blurs } : {}),
		...(scene.arrows.length ? { arrows: scene.arrows } : {}),
		...(scene.images.length ? { images: scene.images } : {}),
		...(scene.voiceCues.length ? { voiceCues: scene.voiceCues } : {}),
		frameTimes,
		frameCount,
		timings,
	};
	return { ...composed, result, outDir, zoomRegions: composed.timeline.zoomRegions };
}

/**
 * Runs a scenario quickly in fast mode (no ffmpeg, no CDP screencast, no output files).
 * Invokes `atEnd(page)` on both success and failure before closing the browser and static server.
 */
export async function dryRunScenario(input: Scenario, opts: DryRunOptions = {}): Promise<DryRunResult> {
	const t0 = performance.now();
	const session = await openScenarioSession(input, opts);
	try {
		const startClock = async (): Promise<SceneClock> => {
			const origin = performance.now();
			return { now: () => performance.now() - origin };
		};
		const scene = new Scene(session.page, session.viewport, startClock, {
			seed: session.scenario.seed,
			pacing: session.scenario.pacing,
			voice: session.scenario.voice,
			fast: true,
		});
		try {
			await session.scenario.run(scene, { baseUrl: session.baseUrl });
			// Validate local asset paths (watermark, image overlays, static music) up front during dry-run.
			const baseDir = opts.scenarioFile ? path.dirname(path.resolve(opts.scenarioFile)) : process.cwd();
			if (session.scenario.look?.watermark?.src) {
				resolveImageDataUrl(session.scenario.look.watermark.src, baseDir);
			}
			for (const img of scene.images) {
				resolveImageDataUrl(img.src, baseDir);
			}
			const music = normalizeMusicConfig(session.scenario.music);
			if (music && music.enabled !== false && music.src && !/^https?:\/\//i.test(music.src)) {
				const resolvedMusic = path.isAbsolute(music.src) ? music.src : path.resolve(baseDir, music.src);
				if (!fs.existsSync(resolvedMusic)) {
					throw new DemoreelError(`music file not found: ${resolvedMusic}`);
				}
			}
			const durationMs = Math.round(performance.now() - t0);
			await opts.atEnd?.(session.page);
			return { ok: true, actions: scene.actions, voiceCues: scene.voiceCues, durationMs };
		} catch (e) {
			const durationMs = Math.round(performance.now() - t0);
			const error: DryRunError = {
				message: e instanceof Error ? e.message : String(e),
				actionIndex: scene.actions.length,
			};
			await opts.onFailure?.(error, session.page);
			await opts.atEnd?.(session.page);
			return { ok: false, actions: scene.actions, voiceCues: scene.voiceCues, durationMs, error };
		}
	} finally {
		await session.close();
	}
}
