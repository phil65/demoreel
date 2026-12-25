/**
 * Background music beds for demoreel: static local files, cached HTTP(S) URLs, or
 * AI-generated instrumental tracks via ElevenLabs Music or Google Lyria (Gemini API),
 * mixed with smooth fade-in/fade-out and deterministic auto-ducking under `scene.say()`.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DemoreelError, ffmpegBin, run } from "./env.ts";
import { sourceToOutputMs } from "./idle.ts";
import type { SpeedRegion, TrimRegion, VoiceCue } from "./types.ts";
import { buildVoiceVtt } from "./voice.ts";

export type MusicProviderName = "elevenlabs" | "gemini";

export const MUSIC_PROVIDERS: readonly MusicProviderName[] = ["elevenlabs", "gemini"];

export interface MusicConfig {
	/** Local audio file path (`.mp3`/`.wav`/`.m4a`/`.ogg`) OR direct `https://` audio URL. */
	src?: string;
	/** AI music provider (`"elevenlabs"` or `"gemini"` Lyria). Requires `prompt`. */
	provider?: MusicProviderName;
	/** Natural-language music prompt for AI generation (e.g. `"upbeat minimal lo-fi tech bed"`). */
	prompt?: string;
	/** Provider model override (default: ElevenLabs `"music_v2_5"`, Gemini `"lyria-3-clip-preview"` / `"lyria-3.5"`). */
	model?: string;
	/** API key override (defaults to `ELEVENLABS_API_KEY` or `GEMINI_API_KEY`). */
	apiKey?: string;
	/** Guarantee instrumental output without vocals (default `true`). */
	instrumental?: boolean;
	/** Base bed volume (`0..1`, default `0.18` with voiceover, `0.35` without voiceover). */
	volume?: number;
	/** Volume multiplier during `scene.say()` cues (`0..1`, default `0.3`; `1` disables ducking). */
	duck?: number;
	/** Fade-in duration in ms (default `800`). */
	fadeInMs?: number;
	/** Fade-out duration in ms (default `1500`). */
	fadeOutMs?: number;
	/** Loop the track when shorter than the video (default `true`). */
	loop?: boolean;
	/** Start offset into the music track in ms (default `0`). */
	startOffsetMs?: number;
	/** Disable background music without removing config (e.g. CLI `--no-music`). */
	enabled?: boolean;
	/** Disk cache directory for downloaded/generated music (default `~/.cache/demoreel/music`). */
	cacheDir?: string;
}

export type MusicInput = string | MusicConfig;

export interface ResolvedMusicTrack {
	filePath: string;
	cached: boolean;
	source: "file" | "url" | MusicProviderName;
}

/** Normalizes shorthand string (`"./bed.mp3"` / `"https://..."`) or `MusicConfig` object. */
export function normalizeMusicConfig(input?: MusicInput): MusicConfig | undefined {
	if (!input) return undefined;
	return typeof input === "string" ? { src: input } : { ...input };
}

/**
 * Merges a base music config (e.g. from `timeline.json`) with an override (e.g. CLI flags),
 * clearing conflicting `src` vs `provider`/`prompt` fields so the override cleanly takes over.
 */
export function mergeMusicConfig(base?: MusicConfig, override?: MusicConfig): MusicConfig | undefined {
	if (!base && !override) return undefined;
	const merged: MusicConfig = { ...base, ...override };
	if (override) {
		if ((override.provider || override.prompt) && !override.src) {
			delete merged.src;
		} else if (override.src) {
			delete merged.provider;
			delete merged.prompt;
		}
	}
	return merged;
}

/** Derives a sidecar `.vtt` path for any video output path without overwriting the video. */
export function sidecarVttPath(videoPath: string): string {
	const p = path.parse(videoPath);
	const candidate = path.join(p.dir, `${p.ext ? p.name : p.base}.vtt`);
	return candidate === videoPath ? `${videoPath}.vtt` : candidate;
}

export function defaultMusicCacheDir(): string {
	const xdg = process.env.XDG_CACHE_HOME;
	const base = xdg && xdg.length > 0 ? xdg : path.join(os.homedir(), ".cache");
	return path.join(base, "demoreel", "music");
}

function sha256(s: string): string {
	return crypto.createHash("sha256").update(s).digest("hex");
}

function extFromMimeOrUrl(mime?: string | null, url?: string): string {
	const m = (mime ?? "").toLowerCase();
	if (m.includes("wav")) return ".wav";
	if (m.includes("ogg")) return ".ogg";
	if (m.includes("mp4") || m.includes("m4a") || m.includes("aac")) return ".m4a";
	if (m.includes("flac")) return ".flac";
	if (m.includes("mpeg") || m.includes("mp3")) return ".mp3";
	if (url) {
		try {
			const ext = path.extname(new URL(url).pathname).toLowerCase();
			if ([".mp3", ".wav", ".m4a", ".ogg", ".flac", ".aac", ".opus"].includes(ext)) return ext;
		} catch {
			// ignore invalid URL
		}
	}
	return ".mp3";
}

/** Bucket AI generation duration to 5s increments so minor pacing tweaks still hit cache. */
export function bucketMusicDurationMs(durationMs: number): number {
	const target = Math.max(10_000, Math.ceil((durationMs + 2000) / 5000) * 5000);
	return Math.min(600_000, target);
}

/** Extracts inline base64 audio from Gemini Interactions API response shapes. */
export function extractLyriaAudio(json: unknown): { data: Buffer; mimeType: string } | null {
	if (!json || typeof json !== "object") return null;
	const obj = json as Record<string, unknown>;

	const tryBlock = (b: unknown): { data: Buffer; mimeType: string } | null => {
		if (!b || typeof b !== "object") return null;
		const rec = b as Record<string, unknown>;
		const mime = (rec.mime_type ?? rec.mimeType) as string | undefined;
		if (typeof rec.data === "string" && (rec.type === "audio" || (mime && mime.startsWith("audio/")))) {
			return { data: Buffer.from(rec.data, "base64"), mimeType: mime ?? "audio/mp3" };
		}
		if (rec.inlineData && typeof rec.inlineData === "object") {
			const inline = rec.inlineData as Record<string, unknown>;
			if (typeof inline.data === "string") {
				return {
					data: Buffer.from(inline.data, "base64"),
					mimeType: String(inline.mimeType ?? inline.mime_type ?? "audio/mp3"),
				};
			}
		}
		return null;
	};

	const direct = tryBlock(obj.output_audio);
	if (direct) return direct;

	if (Array.isArray(obj.outputs)) {
		for (const item of obj.outputs) {
			const hit = tryBlock(item);
			if (hit) return hit;
		}
	}
	if (Array.isArray(obj.steps)) {
		for (const step of obj.steps) {
			const content = (step as Record<string, unknown>)?.content;
			if (Array.isArray(content)) {
				for (const block of content) {
					const hit = tryBlock(block);
					if (hit) return hit;
				}
			}
		}
	}
	return null;
}

/** Resolves a local file, cached HTTP(S) URL, or AI-generated music track to a local audio path. */
export async function resolveMusicTrack(
	config: MusicConfig,
	opts: { durationMs: number; baseDir?: string; fetchImpl?: typeof fetch; log?: (msg: string) => void },
): Promise<ResolvedMusicTrack> {
	const fetchFn = opts.fetchImpl ?? globalThis.fetch;
	const cacheDir = config.cacheDir ?? defaultMusicCacheDir();

	if (config.src) {
		if (/^https?:\/\//i.test(config.src)) {
			fs.mkdirSync(cacheDir, { recursive: true });
			const key = sha256(`url:${config.src}`).slice(0, 24);
			const cachedExisting = findCachedFile(cacheDir, `url-${key}`);
			if (cachedExisting) return { filePath: cachedExisting, cached: true, source: "url" };
			opts.log?.(`downloading background music from ${config.src}...`);
			const res = await fetchFn(config.src);
			if (!res.ok) throw new DemoreelError(`music URL download failed (${res.status}): ${config.src}`);
			const ext = extFromMimeOrUrl(res.headers.get("content-type"), config.src);
			const dest = path.join(cacheDir, `url-${key}${ext}`);
			fs.writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
			return { filePath: dest, cached: false, source: "url" };
		}
		const resolved = path.isAbsolute(config.src) ? config.src : path.resolve(opts.baseDir ?? process.cwd(), config.src);
		if (!fs.existsSync(resolved)) {
			throw new DemoreelError(`music file not found: ${resolved}`);
		}
		return { filePath: resolved, cached: true, source: "file" };
	}

	if (!config.provider) {
		throw new DemoreelError("music config requires either `src` (file path or URL) or `provider` + `prompt`");
	}
	const prompt = config.prompt?.trim();
	if (!prompt) {
		throw new DemoreelError(`music provider "${config.provider}" requires a non-empty \`prompt\``);
	}

	const instrumental = config.instrumental !== false;
	const bucketedMs = bucketMusicDurationMs(opts.durationMs);
	fs.mkdirSync(cacheDir, { recursive: true });

	if (config.provider === "elevenlabs") {
		const model = config.model ?? "music_v2_5";
		const key = sha256(JSON.stringify({ provider: "elevenlabs", model, prompt, instrumental, bucketedMs })).slice(
			0,
			24,
		);
		const dest = path.join(cacheDir, `el-${key}.mp3`);
		if (fs.existsSync(dest)) return { filePath: dest, cached: true, source: "elevenlabs" };

		const apiKey = config.apiKey ?? process.env.ELEVENLABS_API_KEY;
		if (!apiKey) {
			throw new DemoreelError(
				"ElevenLabs Music requires ELEVENLABS_API_KEY (or music.apiKey)",
				"export ELEVENLABS_API_KEY=... or pass a static `music: './bed.mp3'`",
			);
		}
		opts.log?.(`generating ${(bucketedMs / 1000).toFixed(0)}s instrumental bed via ElevenLabs Music...`);
		const res = await fetchFn("https://api.elevenlabs.io/v1/music", {
			method: "POST",
			headers: {
				"xi-api-key": apiKey,
				"content-type": "application/json",
			},
			body: JSON.stringify({
				prompt,
				music_length_ms: bucketedMs,
				force_instrumental: instrumental,
				model_id: model,
			}),
		});
		if (!res.ok) {
			const body = await res.text().catch(() => "");
			throw new DemoreelError(`ElevenLabs Music API error (${res.status}): ${body.slice(0, 300)}`);
		}
		fs.writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
		return { filePath: dest, cached: false, source: "elevenlabs" };
	}

	if (config.provider === "gemini") {
		const model = config.model ?? (bucketedMs <= 35_000 ? "lyria-3-clip-preview" : "lyria-3.5");
		const effectivePrompt =
			instrumental && !/\binstrumental\b/i.test(prompt) ? `${prompt}, instrumental only, no vocals` : prompt;
		const key = sha256(JSON.stringify({ provider: "gemini", model, prompt: effectivePrompt })).slice(0, 24);
		const cachedExisting = findCachedFile(cacheDir, `lyria-${key}`);
		if (cachedExisting) return { filePath: cachedExisting, cached: true, source: "gemini" };

		const apiKey = config.apiKey ?? process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY;
		if (!apiKey) {
			throw new DemoreelError(
				"Google Lyria music requires GEMINI_API_KEY (or music.apiKey)",
				"export GEMINI_API_KEY=... or pass a static `music: './bed.mp3'`",
			);
		}
		opts.log?.(`generating background music via Google Lyria (${model})...`);
		const res = await fetchFn("https://generativelanguage.googleapis.com/v1beta/interactions", {
			method: "POST",
			headers: {
				"x-goog-api-key": apiKey,
				"content-type": "application/json",
			},
			body: JSON.stringify({
				model,
				input: effectivePrompt,
			}),
		});
		if (!res.ok) {
			const body = await res.text().catch(() => "");
			throw new DemoreelError(`Google Lyria API error (${res.status}): ${body.slice(0, 300)}`);
		}
		const json = await res.json();
		const audio = extractLyriaAudio(json);
		if (!audio) {
			throw new DemoreelError("Google Lyria response did not contain an audio block");
		}
		const ext = extFromMimeOrUrl(audio.mimeType);
		const dest = path.join(cacheDir, `lyria-${key}${ext}`);
		fs.writeFileSync(dest, audio.data);
		return { filePath: dest, cached: false, source: "gemini" };
	}

	throw new DemoreelError(
		`unsupported music provider: "${String(config.provider)}" (supported: ${MUSIC_PROVIDERS.join(", ")})`,
	);
}

function findCachedFile(dir: string, stem: string): string | null {
	if (!fs.existsSync(dir)) return null;
	for (const f of fs.readdirSync(dir)) {
		if (f.startsWith(`${stem}.`)) return path.join(dir, f);
	}
	return null;
}

/**
 * Merges voice speech intervals and builds a smooth piecewise-linear ffmpeg `volume` expression
 * that ducks the music bed during speech (ramping down `rampDownSec` before and back up `rampUpSec` after).
 */
export function buildDuckingVolumeExpr(
	baseVolume: number,
	duckFactor: number,
	voiceSpansSec: Array<[number, number]>,
	rampDownSec = 0.25,
	rampUpSec = 0.4,
): string {
	const base = Math.min(2, Math.max(0, baseVolume));
	const duck = Math.min(1, Math.max(0, duckFactor));
	if (voiceSpansSec.length === 0 || duck >= 0.999) {
		return base.toFixed(4);
	}
	const sorted = voiceSpansSec
		.filter(([s, e]) => e > s)
		.map(([s, e]) => [Math.max(0, s), e] as [number, number])
		.sort((a, b) => a[0] - b[0]);
	if (sorted.length === 0) return base.toFixed(4);

	// Merge spans separated by less than rampDown + rampUp so consecutive cues stay smoothly ducked.
	const mergeGap = rampDownSec + rampUpSec + 0.05;
	const merged: Array<[number, number]> = [sorted[0]];
	for (let i = 1; i < sorted.length; i++) {
		const prev = merged[merged.length - 1];
		if (sorted[i][0] <= prev[1] + mergeGap) {
			prev[1] = Math.max(prev[1], sorted[i][1]);
		} else {
			merged.push([...sorted[i]]);
		}
	}

	const terms = merged.map(([s, e]) => {
		const downStart = (s - rampDownSec).toFixed(3);
		const upEnd = (e + rampUpSec).toFixed(3);
		return `clip((t-(${downStart}))/${rampDownSec.toFixed(3)},0,1)*clip(((${upEnd})-t)/${rampUpSec.toFixed(3)},0,1)`;
	});
	const depth = (1 - duck).toFixed(4);
	return `${base.toFixed(4)}*(1-${depth}*(${terms.join("+")}))`;
}

export interface MuxAudioOptions {
	voiceCues?: VoiceCue[];
	musicPath?: string;
	music?: MusicConfig;
	/** Output video duration in ms (used to trim/fade the music bed). */
	outputDurationMs: number;
	baseDir: string;
	trims?: TrimRegion[];
	speeds?: SpeedRegion[];
	/** Output frame rate, used to match OpenScreen's per-segment frame rounding for trims/speeds. */
	frameRate?: number;
	writeVtt?: boolean;
}

/**
 * Muxes voiceover cues and/or a background music bed into an MP4 in a single ffmpeg pass
 * (`-c:v copy`, never re-encoding video), with smooth music fades and automatic ducking under speech.
 */
export async function muxAudioTracks(
	videoPath: string,
	opts: MuxAudioOptions,
): Promise<{ audioMuxed: boolean; musicMuxed: boolean; vttPath?: string }> {
	const trims = opts.trims ?? [];
	const speeds = opts.speeds ?? [];
	const cues = opts.voiceCues ?? [];
	const resolvedVoice = cues
		.map((cue) => ({
			cue,
			wavPath: path.isAbsolute(cue.audioFile) ? cue.audioFile : path.resolve(opts.baseDir, cue.audioFile),
			delayMs: Math.max(0, Math.round(sourceToOutputMs(cue.startMs, trims, speeds, opts.frameRate))),
		}))
		.filter((entry) => fs.existsSync(entry.wavPath));

	const hasVoice = resolvedVoice.length > 0;
	const hasMusic = Boolean(opts.musicPath && fs.existsSync(opts.musicPath));
	if (!hasVoice && !hasMusic) return { audioMuxed: false, musicMuxed: false };

	const args: string[] = ["-y", "-loglevel", "error", "-i", videoPath];
	const filterParts: string[] = [];
	const voiceLabels: string[] = [];
	let nextInputIdx = 1;

	for (const entry of resolvedVoice) {
		args.push("-i", entry.wavPath);
		const idx = nextInputIdx++;
		const label = `v${idx}`;
		filterParts.push(
			`[${idx}:a]aresample=48000,aformat=channel_layouts=stereo,adelay=${entry.delayMs}|${entry.delayMs}[${label}]`,
		);
		voiceLabels.push(`[${label}]`);
	}

	if (hasVoice) {
		if (voiceLabels.length === 1) {
			filterParts.push(`${voiceLabels[0]}anull[vout]`);
		} else {
			filterParts.push(
				`${voiceLabels.join("")}amix=inputs=${voiceLabels.length}:duration=longest:dropout_transition=0:normalize=0[vout]`,
			);
		}
	}

	if (hasMusic && opts.musicPath) {
		const m = opts.music ?? {};
		if (m.loop !== false) args.push("-stream_loop", "-1");
		if (m.startOffsetMs && m.startOffsetMs > 0) {
			args.push("-ss", (m.startOffsetMs / 1000).toFixed(3));
		}
		args.push("-i", opts.musicPath);
		const mIdx = nextInputIdx;

		const durSec = Math.max(0.2, opts.outputDurationMs / 1000);
		const baseVol = m.volume ?? (hasVoice ? 0.18 : 0.35);
		const duck = m.duck ?? 0.3;
		const voiceSpansSec: Array<[number, number]> = resolvedVoice.map((v) => [
			v.delayMs / 1000,
			(v.delayMs + v.cue.durationMs) / 1000,
		]);
		const volExpr = buildDuckingVolumeExpr(baseVol, duck, voiceSpansSec);

		const fadeInSec = Math.min(durSec / 2, Math.max(0, (m.fadeInMs ?? 800) / 1000));
		const fadeOutSec = Math.min(durSec / 2, Math.max(0, (m.fadeOutMs ?? 1500) / 1000));
		const chain: string[] = [
			`[${mIdx}:a]aresample=48000`,
			"aformat=channel_layouts=stereo",
			`atrim=0:${durSec.toFixed(3)}`,
			"asetpts=PTS-STARTPTS",
			`volume='${volExpr}':eval=frame`,
		];
		if (fadeInSec > 0.01) chain.push(`afade=t=in:st=0:d=${fadeInSec.toFixed(3)}`);
		if (fadeOutSec > 0.01) {
			const fadeOutStart = Math.max(0, durSec - fadeOutSec);
			chain.push(`afade=t=out:st=${fadeOutStart.toFixed(3)}:d=${fadeOutSec.toFixed(3)}`);
		}
		filterParts.push(`${chain.join(",")}[mout]`);
	}

	if (hasVoice && hasMusic) {
		filterParts.push("[vout][mout]amix=inputs=2:duration=longest:dropout_transition=0:normalize=0[aout]");
	} else if (hasVoice) {
		filterParts.push("[vout]anull[aout]");
	} else {
		filterParts.push("[mout]anull[aout]");
	}

	const tmpOut = `${videoPath}.audio.tmp.mp4`;
	args.push(
		"-filter_complex",
		filterParts.join(";"),
		"-map",
		"0:v:0",
		"-map",
		"[aout]",
		"-c:v",
		"copy",
		"-c:a",
		"aac",
		"-b:a",
		"192k",
		"-movflags",
		"+faststart",
		tmpOut,
	);
	await run(ffmpegBin(), args);
	fs.renameSync(tmpOut, videoPath);

	let vttPath: string | undefined;
	if (hasVoice && opts.writeVtt !== false) {
		vttPath = sidecarVttPath(videoPath);
		fs.writeFileSync(vttPath, buildVoiceVtt(cues, trims, speeds, 8, opts.frameRate));
	}
	return { audioMuxed: true, musicMuxed: hasMusic, vttPath };
}
