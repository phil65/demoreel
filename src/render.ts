/**
 * Headless export: serves the prebuilt renderer bundle (dist/renderer, OpenScreen's
 * VideoExporter) from a tiny local server, opens it in headless Chromium and lets OpenScreen's
 * own WebCodecs + Pixi pipeline render the MP4. Validation runs OpenScreen's
 * validateProjectData / normalizeProjectEditor in Node (dist/openscreen/project.js).
 */
import fs from "node:fs";
import path from "node:path";
import type { Page } from "playwright";
import { DemoreelError, type GpuMode, launchChromium, renderArgs } from "./env.ts";
import { sourceToOutputMs } from "./idle.ts";
import {
	mergeMusicConfig,
	type MusicConfig,
	type MusicInput,
	muxAudioTracks,
	normalizeMusicConfig,
	resolveMusicTrack,
	sidecarVttPath,
} from "./music.ts";
import { openscreenProjectApi, rendererDir, validateWallpaper } from "./openscreen.ts";
import { type Handler, sendFile, serveStatic } from "./server.ts";
import { probeDuration } from "./sheet.ts";
import type { SpeedRegion, TrimRegion, VoiceCue } from "./types.ts";
import { lintVoiceCues, type VoiceConfig } from "./voice.ts";

export interface CursorStyle {
	/** Cursor scale (OpenScreen default 3). */
	size?: number;
	smoothing?: number;
	motionBlur?: number;
	clickBounce?: number;
	show?: boolean;
}

export interface RenderOptions {
	projectPath: string;
	/** Default: the project path with `.mp4`. */
	outputPath?: string;
	frameRate?: number;
	/** OpenScreen export quality: medium (720p), good (1080p), source. Default: the project's. */
	quality?: "medium" | "good" | "source";
	/** Default: the scenario's `cursor`, from `timeline.json`. */
	cursor?: CursorStyle;
	/** Optional background music override (takes precedence over `timeline.json`). */
	music?: MusicInput;
	/** `"auto"` (default): use the GPU if one works, else SwiftShader with a warning. */
	gpu?: GpuMode;
	/** Print browser console output. */
	verbose?: boolean;
	/** Progress / warning logger (default: console.error). */
	log?: (msg: string) => void;
	/** Called with 0-100. */
	onProgress?: (percent: number) => void;
	timeoutMs?: number;
}

export interface RenderResult {
	outputPath: string;
	width: number;
	height: number;
	bitrate: number;
	bytes: number;
	warnings: string[];
	gpu: boolean;
	renderMs: number;
	setupMs: number;
	totalMs: number;
	audioMuxed?: boolean;
	musicMuxed?: boolean;
	vttPath?: string;
}

function readProject(projectPath: string) {
	if (!fs.existsSync(projectPath)) throw new DemoreelError(`project not found: ${projectPath}`);
	try {
		return JSON.parse(fs.readFileSync(projectPath, "utf8"));
	} catch (e) {
		throw new DemoreelError(`${projectPath} is not valid JSON: ${(e as Error).message}`);
	}
}

/**
 * Resolves the project's screen video (absolute, or relative to the project file). In a copied or moved output
 * directory, that is the recording there: the project still has the path of the old place.
 */
export function projectVideoPath(
	project: { media?: { screenVideoPath?: string }; videoPath?: string },
	projectPath: string,
) {
	const v = project.media?.screenVideoPath ?? project.videoPath;
	if (!v) throw new DemoreelError(`${projectPath} has no media.screenVideoPath`);
	const p = v.startsWith("file://") ? new URL(v).pathname : v;
	const dir = path.dirname(projectPath);
	const own = path.join(dir, path.basename(p));
	if (fs.existsSync(own) && recordingName(dir) === path.basename(p)) return own;
	return path.isAbsolute(p) ? p : path.resolve(dir, p);
}

/** The recording's file name, if `dir` is the output directory of a run. */
function recordingName(dir: string): string | undefined {
	try {
		return JSON.parse(fs.readFileSync(path.join(dir, "timeline.json"), "utf8")).files?.recording;
	} catch {
		return undefined;
	}
}

/** The regions without their ids, to compare two lists. */
const regionKey = (list: (TrimRegion & { speed?: number })[] = []) =>
	JSON.stringify([...list].sort((a, b) => a.startMs - b.startMs).map((r) => [r.startMs, r.endMs, r.speed]));

/**
 * Opens the prebuilt renderer bundle in headless Chromium, lets `fn` call into it and stores the
 * MP4 it uploads at `outputPath`.
 */
export async function withRendererPage<T>(
	opts: Pick<RenderOptions, "gpu" | "verbose" | "onProgress"> & { outputPath: string; log: (msg: string) => void },
	handlers: Handler[],
	fn: (page: Page, software: boolean) => Promise<T>,
): Promise<{ result: T; gpu: boolean; readyAt: number }> {
	const { outputPath, log } = opts;
	const receiveOutput: Handler = (req, res, url) => {
		if (url.pathname !== "/__demoreel/output" || req.method !== "POST") return false;
		const tmp = `${outputPath}.part`;
		const out = fs.createWriteStream(tmp);
		req.pipe(out);
		out.on("finish", () => {
			fs.renameSync(tmp, outputPath);
			res.writeHead(200).end("ok");
		});
		out.on("error", (e) => res.writeHead(500).end(String(e)));
		return true;
	};
	const server = await serveStatic(rendererDir(), [...handlers, receiveOutput]);
	try {
		const gl = await renderArgs(opts.gpu ?? "auto", log);
		const browser = await launchChromium({ args: gl.args });
		try {
			const page = await browser.newPage();
			page.on("console", (m) => {
				const t = m.text();
				if (t.startsWith("[demoreel] progress ")) {
					opts.onProgress?.(Number(t.slice(20)));
					return;
				}
				if (opts.verbose) log(`  [browser] ${t}`);
			});
			page.on("pageerror", (e) => {
				if (opts.verbose) log(`  [pageerror] ${e.message}`);
			});
			await page.goto(`${server.url}/index.html`);
			await page.waitForFunction(() => (window as unknown as { demoreelReady?: boolean }).demoreelReady, null, {
				timeout: 60_000,
			});
			const readyAt = Date.now();
			return { result: await fn(page, !gl.gpu), gpu: gl.gpu, readyAt };
		} finally {
			await browser.close().catch(() => {});
		}
	} catch (e) {
		const msg = (e as Error).message ?? String(e);
		if (/VideoEncoder|isConfigSupported|codec/i.test(msg) && !/upload/.test(msg)) {
			throw new DemoreelError(
				`rendering failed in the browser: ${msg.split("\n")[0]}`,
				"try --no-gpu, or `demoreel doctor`",
			);
		}
		throw e;
	} finally {
		await server.close();
	}
}

export async function renderProject(opts: RenderOptions): Promise<RenderResult> {
	const t0 = Date.now();
	const log = opts.log ?? ((m: string) => console.error(m));
	const projectPath = path.resolve(opts.projectPath);
	const project = readProject(projectPath);
	const v = await validateProject(projectPath);
	if (!v.valid) throw new DemoreelError(`${projectPath} fails OpenScreen's validateProjectData()`);
	if (v.renderErrors) throw new DemoreelError(`${projectPath}: ${v.renderErrors.join("; ")}`);
	const videoPath = projectVideoPath(project, projectPath);
	if (!fs.existsSync(videoPath)) throw new DemoreelError(`recording not found: ${videoPath}`, "re-run `demoreel run`");
	const cursorFile = `${videoPath}.cursor.json`;
	const cursorData = fs.existsSync(cursorFile) ? JSON.parse(fs.readFileSync(cursorFile, "utf8")) : null;
	const outputPath = path.resolve(opts.outputPath ?? projectPath.replace(/\.openscreen$/, "") + ".mp4");
	fs.mkdirSync(path.dirname(outputPath), { recursive: true });
	const mediaUrl = `/__demoreel/media/${encodeURIComponent(path.basename(videoPath))}`;

	const serveMedia: Handler = (req, res, url) => {
		if (url.pathname !== mediaUrl) return false;
		sendFile(req, res, videoPath);
		return true;
	};
	const preWarnings: string[] = [];
	const projectDir = path.dirname(projectPath);
	const timelinePath = path.join(projectDir, "timeline.json");
	let tl: {
		voiceCues?: VoiceCue[];
		trimRegions?: TrimRegion[];
		speedRegions?: SpeedRegion[];
		options?: { cursor?: CursorStyle; voice?: VoiceConfig; music?: MusicConfig };
	} | null = null;
	if (fs.existsSync(timelinePath)) {
		try {
			tl = JSON.parse(fs.readFileSync(timelinePath, "utf8"));
		} catch (e) {
			preWarnings.push(`timeline.json parse skipped: ${(e as Error).message}`);
		}
	}
	let safeCursor: CursorStyle = { ...tl?.options?.cursor, ...opts.cursor };
	if (safeCursor.size !== undefined && (safeCursor.size > 8 || safeCursor.size < 0.5)) {
		const clamped = Math.min(8, Math.max(0.5, safeCursor.size));
		preWarnings.push(
			`cursor.size=${safeCursor.size} is a scale multiplier (default 3, not pixels) — clamped to ${clamped}`,
		);
		safeCursor = { ...safeCursor, size: clamped };
	}
	const frameRate = opts.frameRate ?? 30;
	const { result, gpu, readyAt } = await withRendererPage({ ...opts, log, outputPath }, [serveMedia], (page) =>
		page.evaluate(
			(req) =>
				(window as unknown as { demoreel: { render(r: unknown): Promise<Record<string, unknown>> } }).demoreel.render(
					req,
				),
			{
				project,
				cursorData,
				videoUrl: mediaUrl,
				frameRate,
				quality: opts.quality,
				cursor: safeCursor,
			},
		),
	);
	const tReady = readyAt;
	const warnings = [...preWarnings, ...((result.warnings as string[]) ?? [])];
	let bytes = result.bytes as number;
	let audioMuxed = false;
	let musicMuxed = false;
	let vttPath: string | undefined;

	// Mux voiceCues and/or background music into the MP4 (stream-copying video via `-c:v copy`).
	// The picture has the cuts of the project, which may have been edited in OpenScreen since timeline.json was written.
	const { trimRegions: trims, speedRegions: speeds } = v.normalized as {
		trimRegions: TrimRegion[];
		speedRegions: SpeedRegion[];
	};
	if (tl && regionKey(trims) + regionKey(speeds) !== regionKey(tl.trimRegions) + regionKey(tl.speedRegions)) {
		warnings.push(
			"the project has other cuts than timeline.json: the video follows them, the times in marks.json don't",
		);
	}
	const allCues = tl?.voiceCues ?? [];
	// What is said in a part that was cut goes with the picture.
	const outMs = (ms: number) => sourceToOutputMs(ms, trims, speeds, frameRate);
	const voiceCues = allCues.filter((c) => outMs(c.endMs) > outMs(c.startMs));
	const writeVtt = tl?.options?.voice?.captions !== "off";
	if (writeVtt && allCues.length && !voiceCues.length) fs.rmSync(sidecarVttPath(outputPath), { force: true });
	const baseMusic = normalizeMusicConfig(tl?.options?.music);
	const overrideMusic = normalizeMusicConfig(opts.music);
	const effectiveMusic = mergeMusicConfig(baseMusic, overrideMusic);
	const incompleteAiMusic = Boolean(
		effectiveMusic &&
		effectiveMusic.enabled !== false &&
		!effectiveMusic.src &&
		Boolean(effectiveMusic.provider) !== Boolean(effectiveMusic.prompt),
	);
	if (incompleteAiMusic && effectiveMusic) {
		warnings.push(
			effectiveMusic.provider
				? `audio mux skipped: music provider "${effectiveMusic.provider}" requires --music-prompt (or music.prompt)`
				: "audio mux skipped: --music-prompt requires --music-provider (or music.provider)",
		);
	}
	const wantsMusic = Boolean(
		effectiveMusic &&
		effectiveMusic.enabled !== false &&
		(effectiveMusic.src || (effectiveMusic.provider && effectiveMusic.prompt)),
	);

	if (voiceCues.length > 0 || wantsMusic) {
		try {
			const outDurMs = Math.round((await probeDuration(outputPath)) * 1000);
			let musicPath: string | undefined;
			if (wantsMusic && effectiveMusic) {
				const resolved = await resolveMusicTrack(effectiveMusic, {
					durationMs: outDurMs,
					baseDir: projectDir,
					log,
				});
				musicPath = resolved.filePath;
			}
			const mux = await muxAudioTracks(outputPath, {
				voiceCues,
				musicPath,
				music: effectiveMusic,
				outputDurationMs: outDurMs,
				baseDir: projectDir,
				trims,
				speeds,
				frameRate,
				writeVtt,
			});
			audioMuxed = mux.audioMuxed;
			musicMuxed = mux.musicMuxed;
			vttPath = mux.vttPath;
			if (audioMuxed && fs.existsSync(outputPath)) {
				bytes = fs.statSync(outputPath).size;
			}
			if (voiceCues.length > 0) {
				const voiceFindings = lintVoiceCues(voiceCues, outDurMs, trims, speeds, frameRate);
				for (const f of voiceFindings) warnings.push(`[voice:${f.severity}] ${f.message}`);
			}
		} catch (e) {
			warnings.push(`audio mux skipped: ${(e as Error).message}`);
		}
	}

	return {
		outputPath,
		width: result.width as number,
		height: result.height as number,
		bitrate: result.bitrate as number,
		bytes,
		warnings,
		renderMs: result.renderMs as number,
		gpu,
		setupMs: tReady - t0,
		totalMs: Date.now() - t0,
		...(audioMuxed ? { audioMuxed } : {}),
		...(musicMuxed ? { musicMuxed } : {}),
		...(vttPath ? { vttPath } : {}),
	};
}

export interface ValidationResult {
	/** Whether OpenScreen accepts the project. */
	valid: boolean;
	/** Media paths as OpenScreen resolves them. */
	media: unknown;
	/** Editor fields OpenScreen's normalizeProjectEditor would change (should be empty). */
	changedByNormalize: string[];
	/** The normalised editor state (what OpenScreen would load). */
	normalized: Record<string, unknown> | null;
	/** Why demoreel cannot render a valid project (a wallpaper only the OpenScreen app has). */
	renderErrors?: string[];
}

/** Runs OpenScreen's own validateProjectData / normalizeProjectEditor on a project (file or object). */
export async function validateProject(project: string | Record<string, unknown>): Promise<ValidationResult> {
	const data = typeof project === "string" ? readProject(path.resolve(project)) : project;
	const os = await openscreenProjectApi();
	const valid = os.validateProjectData(data);
	if (!valid) return { valid: false, media: null, changedByNormalize: [], normalized: null };
	const normalized = os.normalizeProjectEditor((data as { editor: unknown }).editor);
	const changedByNormalize: string[] = [];
	for (const [k, v] of Object.entries((data as { editor: Record<string, unknown> }).editor)) {
		if (JSON.stringify(v) !== JSON.stringify(normalized[k])) changedByNormalize.push(k);
	}
	const wallpaperError = validateWallpaper(normalized.wallpaper as string);
	return {
		valid,
		media: os.resolveProjectMedia(data),
		changedByNormalize,
		normalized,
		...(wallpaperError ? { renderErrors: [wallpaperError] } : {}),
	};
}
