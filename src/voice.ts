/**
 * Voiceover synthesis (backed by `@phil65/anyvoice`), WebVTT subtitle generation,
 * ffmpeg AAC audio muxing, and automated audio/sync linting for agent review.
 */
import fs from "node:fs";
import path from "node:path";
import { VoiceClient } from "@phil65/anyvoice";
import { DemoreelError, ffmpegBin, run } from "./env.ts";
import { sourceToOutputMs } from "./idle.ts";
import type { Caption, CaptionAnimation, SpeedRegion, TrimRegion, VoiceCue, WordTiming } from "./types.ts";

export type VoiceProviderName = "edge" | "openai" | "openrouter" | "elevenlabs" | "gemini" | "cartesia" | "deepgram";

export const VOICE_PROVIDERS: readonly VoiceProviderName[] = [
	"edge",
	"openai",
	"openrouter",
	"elevenlabs",
	"gemini",
	"cartesia",
	"deepgram",
];

export interface VoiceConfig {
	/** TTS provider (default `"edge"` — free, no API key required). */
	provider?: VoiceProviderName;
	/** Provider voice ID (e.g. `"en-US-AndrewMultilingualNeural"`, `"nova"`, `"Kore"`, `"aura-2-thalia-en"`). */
	voice?: string;
	/** Provider model (e.g. `"gpt-4o-mini-tts"`, `"gemini-2.5-flash-preview-tts"`, `"sonic-3"`, `"eleven_flash_v2_5"`). */
	model?: string;
	/** API key override (defaults to provider env var: `OPENAI_API_KEY`, `OPENROUTER_API_KEY`, `ELEVENLABS_API_KEY`, `GEMINI_API_KEY`, `CARTESIA_API_KEY`, `DEEPGRAM_API_KEY`; required explicitly when using a custom `baseUrl` on non-OpenAI providers). */
	apiKey?: string;
	/** Custom base URL (e.g. local Kokoro/Speaches server for `openai`). */
	baseUrl?: string;
	/** Optional language/locale hint (BCP-47 for `gemini` e.g. `"en-US"`, ISO-639-1 for `cartesia` e.g. `"en"`). */
	language?: string;
	/** Default speech speed multiplier (`1.0` = normal). */
	speed?: number;
	/** Default pitch offset in Hz (`0` = neutral). */
	pitch?: number;
	/** Default volume multiplier (`1.0` = normal). */
	volume?: number;
	/** Default natural-language delivery instructions (OpenAI `gpt-4o-mini-tts`). */
	instructions?: string;
	/** Minimum silence gap between chained `scene.say()` cues (ms, default `250`). */
	gapMs?: number;
	/** Extra hold after a blocking cue finishes speaking (ms, default `220`). */
	padMs?: number;
	/** Subtitle mode: `"vtt"` (default sidecar `.vtt`), `"burned"` (also draw on-video caption), or `"off"`. */
	captions?: "vtt" | "burned" | "off";
	/** SHA-256 disk cache directory (default `.demoreel/voice-cache`). */
	cacheDir?: string;
	/** Set to `false` to skip TTS synthesis (e.g. `--no-voice`). */
	enabled?: boolean;
}

export interface SayDeliveryOptions {
	voice?: string;
	speed?: number;
	pitch?: number;
	volume?: number;
	instructions?: string;
}

export interface SynthesizedCue {
	wav: Buffer;
	durationMs: number;
	sampleRate: number;
	channels: number;
	timings: WordTiming[];
}

/** Minimal synthesis backend interface (implemented by `@phil65/anyvoice`, mockable in tests). */
export interface VoiceSynthesizer {
	synthesize(text: string, opts?: SayDeliveryOptions): Promise<SynthesizedCue>;
}

export interface VoiceFinding {
	severity: "error" | "warning";
	code: string;
	message: string;
	cueId?: string;
}

export const DEFAULT_VOICE_GAP_MS = 250;
export const DEFAULT_VOICE_PAD_MS = 220;

/** Creates a cached `@phil65/anyvoice` synthesizer from a `VoiceConfig`. */
export function createVoiceSynthesizer(
	config: VoiceConfig = {},
	defaultCacheDir = path.resolve(".demoreel/voice-cache"),
): VoiceSynthesizer {
	const provider: VoiceProviderName = config.provider ?? "edge";
	let client: VoiceClient;
	try {
		if (provider === "edge") {
			client = VoiceClient.edge(config.voice);
		} else if (provider === "openai") {
			client = VoiceClient.openai({
				apiKey: config.apiKey,
				baseUrl: config.baseUrl,
				model: config.model,
				voice: config.voice,
			});
		} else if (provider === "openrouter") {
			client = VoiceClient.openrouter({
				apiKey: config.apiKey,
				baseUrl: config.baseUrl,
				model: config.model,
				voice: config.voice,
			});
		} else if (provider === "elevenlabs") {
			client = VoiceClient.elevenlabs({
				apiKey: config.apiKey,
				baseUrl: config.baseUrl,
				model: config.model,
				voice: config.voice,
			});
		} else if (provider === "gemini") {
			client = VoiceClient.gemini({
				apiKey: config.apiKey,
				baseUrl: config.baseUrl,
				model: config.model,
				voice: config.voice,
				languageCode: config.language,
			});
		} else if (provider === "cartesia") {
			client = VoiceClient.cartesia({
				apiKey: config.apiKey,
				baseUrl: config.baseUrl,
				model: config.model,
				voice: config.voice,
				language: config.language,
			});
		} else if (provider === "deepgram") {
			client = VoiceClient.deepgram({
				apiKey: config.apiKey,
				baseUrl: config.baseUrl,
				voice: config.voice,
			});
		} else {
			throw new DemoreelError(`unknown voice provider: ${String(provider)}`, `use ${VOICE_PROVIDERS.join(", ")}`);
		}
	} catch (e) {
		if (e instanceof DemoreelError) throw e;
		const envHint: Partial<Record<VoiceProviderName, string>> = {
			openai: "OPENAI_API_KEY",
			openrouter: "OPENROUTER_API_KEY",
			elevenlabs: "ELEVENLABS_API_KEY",
			gemini: "GEMINI_API_KEY",
			cartesia: "CARTESIA_API_KEY",
			deepgram: "DEEPGRAM_API_KEY",
		};
		const envVar = envHint[provider];
		const hint =
			config.baseUrl && !config.apiKey && provider !== "openai"
				? "pass apiKey explicitly when using a custom baseUrl (environment API keys are not sent to custom URLs)"
				: envVar
					? `set ${envVar} or switch to provider: 'edge' (free)`
					: undefined;
		throw new DemoreelError(`failed to initialise voice provider "${provider}": ${(e as Error).message}`, hint);
	}

	const cacheDir = path.resolve(config.cacheDir ?? defaultCacheDir);
	const cached = client.withCache(cacheDir);
	const TRANSIENT_RE =
		/websocket|connection reset|econnreset|etimedout|timed out|os error 104|broken pipe|429|502|503|504/i;

	return {
		async synthesize(text: string, opts: SayDeliveryOptions = {}): Promise<SynthesizedCue> {
			const callOpts = {
				voice: opts.voice ?? config.voice,
				speed: opts.speed ?? config.speed,
				pitch: opts.pitch ?? config.pitch,
				volume: opts.volume ?? config.volume,
				instructions: opts.instructions ?? config.instructions,
			};
			const delays = [400, 1000];
			let lastErr: unknown;
			let res: Awaited<ReturnType<typeof cached.synthesize>> | undefined;
			for (let attempt = 0; attempt <= delays.length; attempt++) {
				try {
					res = await cached.synthesize(text, callOpts);
					break;
				} catch (e) {
					lastErr = e;
					const msg = e instanceof Error ? e.message : String(e);
					if (attempt === delays.length || !TRANSIENT_RE.test(msg)) throw e;
					await new Promise((r) => setTimeout(r, delays[attempt]));
				}
			}
			if (!res) throw lastErr;
			return {
				wav: Buffer.from(res.wav),
				durationMs: Math.round(res.durationMs),
				sampleRate: res.sampleRate,
				channels: res.channels,
				timings: res.timings.map((t) => ({
					text: t.text,
					offsetMs: Math.round(t.offsetMs),
					durationMs: Math.round(t.durationMs),
					estimated: Boolean(t.estimated),
				})),
			};
		},
	};
}

/** Matches a word in `timings` (case-insensitive, stripping outer punctuation) starting at `fromIndex`. */
export function findWordTiming(
	timings: WordTiming[],
	query: string | RegExp,
	fromIndex = 0,
): { timing: WordTiming; index: number } | null {
	const norm = (s: string) => s.toLowerCase().replace(/^[^\p{L}\p{N}\p{M}]+|[^\p{L}\p{N}\p{M}]+$/gu, "");
	const needle = typeof query === "string" ? norm(query) : null;
	if (needle === "") return null;
	const searchFrom = (start: number) => {
		if (typeof query === "string") {
			for (let i = start; i < timings.length; i++) {
				if (norm(timings[i].text) === needle) return { timing: timings[i], index: i };
			}
			for (let i = start; i < timings.length; i++) {
				if (timings[i].text.toLowerCase().includes(needle as string)) return { timing: timings[i], index: i };
			}
			return null;
		}
		for (let i = start; i < timings.length; i++) {
			if (query.test(timings[i].text)) return { timing: timings[i], index: i };
		}
		return null;
	};
	return searchFrom(fromIndex) ?? (fromIndex > 0 ? searchFrom(0) : null);
}

function formatVttTimestamp(ms: number): string {
	const clamped = Math.max(0, Math.round(ms));
	const h = Math.floor(clamped / 3_600_000);
	const m = Math.floor((clamped % 3_600_000) / 60_000);
	const s = Math.floor((clamped % 60_000) / 1000);
	const frac = clamped % 1000;
	const pad2 = (n: number) => String(n).padStart(2, "0");
	const pad3 = (n: number) => String(n).padStart(3, "0");
	return `${pad2(h)}:${pad2(m)}:${pad2(s)}.${pad3(frac)}`;
}

/** Builds a WebVTT subtitle file from voice cues, mapped onto rendered output timestamps. */
export function buildVoiceVtt(
	cues: VoiceCue[],
	trims: TrimRegion[] = [],
	speeds: SpeedRegion[] = [],
	wordsPerCue = 8,
	frameRate?: number,
): string {
	const lines: string[] = ["WEBVTT", ""];
	const chunkSize = Math.max(1, wordsPerCue);

	for (const cue of cues) {
		const outStart = Math.max(0, Math.round(sourceToOutputMs(cue.startMs, trims, speeds, frameRate)));
		if (cue.timings.length === 0) {
			lines.push(`${formatVttTimestamp(outStart)} --> ${formatVttTimestamp(outStart + cue.durationMs)}`);
			lines.push(cue.text.trim());
			lines.push("");
			continue;
		}
		for (let i = 0; i < cue.timings.length; i += chunkSize) {
			const group = cue.timings.slice(i, i + chunkSize);
			const first = group[0];
			const last = group[group.length - 1];
			const start = outStart + first.offsetMs;
			const end = Math.max(start + 150, outStart + last.offsetMs + last.durationMs);
			lines.push(`${formatVttTimestamp(start)} --> ${formatVttTimestamp(end)}`);
			lines.push(group.map((w) => w.text).join(" "));
			lines.push("");
		}
	}
	return lines.join("\n");
}

/**
 * Splits a spoken `VoiceCue` into balanced, word-timed burned-in `Caption` chunks
 * so longer narrations never overflow or wrap awkwardly on screen. Short cues
 * (`<= maxWords` words or without word timings) stay as a single caption.
 */
export function chunkVoiceCaptions(
	cue: VoiceCue,
	opts: { maxWords?: number; animation?: CaptionAnimation } = {},
): Caption[] {
	const maxWords = Math.max(1, opts.maxWords ?? 7);
	const anim = opts.animation ? { animation: opts.animation } : {};
	const text = cue.text.trim();
	if (!text) return [];
	if (cue.timings.length <= maxWords || cue.timings.length === 0) {
		return [{ text, startMs: cue.startMs, endMs: cue.endMs, ...anim }];
	}
	const numChunks = Math.ceil(cue.timings.length / maxWords);
	const perChunk = Math.ceil(cue.timings.length / numChunks);
	const out: Caption[] = [];
	for (let i = 0; i < cue.timings.length; i += perChunk) {
		const group = cue.timings.slice(i, i + perChunk);
		const nextGroup = cue.timings[i + perChunk];
		const first = group[0];
		const last = group[group.length - 1];
		const startMs = Math.round(cue.startMs + first.offsetMs);
		const naturalEnd = Math.round(cue.startMs + last.offsetMs + last.durationMs);
		const endMs = nextGroup
			? Math.max(startMs + 200, Math.min(cue.endMs, Math.round(cue.startMs + nextGroup.offsetMs)))
			: Math.max(startMs + 200, cue.endMs, naturalEnd);
		out.push({ text: group.map((w) => w.text).join(" "), startMs, endMs, ...anim });
	}
	return out;
}

/**
 * Mixes all voice cue `.wav` files into an AAC audio track at their post-trim output timestamps
 * and stream-copies the video (`-c:v copy`) so OpenScreen's H.264 output is never re-encoded.
 */
export async function muxVoiceTrack(
	videoPath: string,
	cues: VoiceCue[],
	baseDir: string,
	opts: { trims?: TrimRegion[]; speeds?: SpeedRegion[]; frameRate?: number; writeVtt?: boolean } = {},
): Promise<{ audioMuxed: boolean; vttPath?: string }> {
	if (cues.length === 0) return { audioMuxed: false };
	const trims = opts.trims ?? [];
	const speeds = opts.speeds ?? [];

	const resolved = cues
		.map((cue) => ({
			cue,
			wavPath: path.isAbsolute(cue.audioFile) ? cue.audioFile : path.resolve(baseDir, cue.audioFile),
			delayMs: Math.max(0, Math.round(sourceToOutputMs(cue.startMs, trims, speeds, opts.frameRate))),
		}))
		.filter((entry) => fs.existsSync(entry.wavPath));

	if (resolved.length === 0) return { audioMuxed: false };

	const args: string[] = ["-y", "-loglevel", "error", "-i", videoPath];
	for (const entry of resolved) args.push("-i", entry.wavPath);

	const filterParts: string[] = [];
	const labels: string[] = [];
	for (let i = 0; i < resolved.length; i++) {
		const idx = i + 1;
		const delay = resolved[i].delayMs;
		const label = `a${idx}`;
		filterParts.push(`[${idx}:a]aresample=48000,aformat=channel_layouts=stereo,adelay=${delay}|${delay}[${label}]`);
		labels.push(`[${label}]`);
	}
	if (resolved.length === 1) {
		filterParts.push(`${labels[0]}anull[aout]`);
	} else {
		// normalize=0 preserves each voice clip's full loudness instead of dividing by N.
		filterParts.push(
			`${labels.join("")}amix=inputs=${resolved.length}:duration=longest:dropout_transition=0:normalize=0[aout]`,
		);
	}

	const tmpOut = `${videoPath}.voiced.tmp.mp4`;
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
	if (opts.writeVtt !== false) {
		const p = path.parse(videoPath);
		const candidate = path.join(p.dir, `${p.ext ? p.name : p.base}.vtt`);
		vttPath = candidate === videoPath ? `${videoPath}.vtt` : candidate;
		fs.writeFileSync(vttPath, buildVoiceVtt(cues, trims, speeds, 8, opts.frameRate));
	}
	return { audioMuxed: true, vttPath };
}

/**
 * Automated audio/sync checks so an agent (which cannot listen to the MP4) gets deterministic
 * feedback on overlaps, clipping, trim collisions, and speech↔action pacing mismatches.
 */
export function lintVoiceCues(
	cues: VoiceCue[],
	outputDurationMs: number,
	trims: TrimRegion[] = [],
	speeds: SpeedRegion[] = [],
	frameRate?: number,
): VoiceFinding[] {
	if (cues.length === 0) return [];
	const findings: VoiceFinding[] = [];
	const mapped = cues
		.map((cue) => {
			const outStart = Math.round(sourceToOutputMs(cue.startMs, trims, speeds, frameRate));
			return { cue, outStart, outEnd: outStart + cue.durationMs };
		})
		.sort((a, b) => a.outStart - b.outStart);

	for (let i = 0; i < mapped.length; i++) {
		const { cue, outStart, outEnd } = mapped[i];
		if (i > 0) {
			const prev = mapped[i - 1];
			if (outStart < prev.outEnd - 20) {
				findings.push({
					severity: "error",
					code: "voice-overlap",
					cueId: cue.id,
					message: `${cue.id} overlaps ${prev.cue.id} by ${prev.outEnd - outStart}ms`,
				});
			}
		}
		if (outEnd > outputDurationMs + 150) {
			findings.push({
				severity: "error",
				code: "voice-clipped-end",
				cueId: cue.id,
				message: `${cue.id} ends at ${(outEnd / 1000).toFixed(2)}s, past video end ${(outputDurationMs / 1000).toFixed(2)}s`,
			});
		}
		for (const t of trims) {
			if (t.startMs < cue.endMs && t.endMs > cue.startMs) {
				findings.push({
					severity: "error",
					code: "voice-trim-collision",
					cueId: cue.id,
					message: `${cue.id} intersects trim region ${t.id} (${t.startMs}-${t.endMs}ms)`,
				});
			}
		}
		for (const s of speeds) {
			if (s.startMs < cue.endMs && s.endMs > cue.startMs) {
				findings.push({
					severity: "error",
					code: "voice-speed-collision",
					cueId: cue.id,
					message: `${cue.id} intersects speed region ${s.id} (${s.startMs}-${s.endMs}ms)`,
				});
			}
		}
		const words = cue.text.trim().split(/\s+/).filter(Boolean).length;
		if (words > 28) {
			findings.push({
				severity: "warning",
				code: "voice-long-cue",
				cueId: cue.id,
				message: `${cue.id} has ${words} words (${(cue.durationMs / 1000).toFixed(1)}s) — consider splitting into two shorter beats`,
			});
		}
		if (cue.actionDurationMs !== undefined) {
			const excessSpeech = cue.durationMs - cue.actionDurationMs;
			const excessAction = cue.actionDurationMs - cue.durationMs;
			if (excessSpeech > 3000) {
				findings.push({
					severity: "warning",
					code: "voice-longer-than-action",
					cueId: cue.id,
					message: `${cue.id} held static for ${(excessSpeech / 1000).toFixed(1)}s after its UI actions finished — trim the wording or add a highlight`,
				});
			} else if (excessAction > 3500) {
				findings.push({
					severity: "warning",
					code: "action-longer-than-voice",
					cueId: cue.id,
					message: `${cue.id} actions ran ${(excessAction / 1000).toFixed(1)}s after narration ended — consider a follow-up beat`,
				});
			}
		}
	}

	const totalSpokenMs = cues.reduce((sum, c) => sum + c.durationMs, 0);
	if (cues.length >= 3 && outputDurationMs > 0 && totalSpokenMs / outputDurationMs > 0.9) {
		findings.push({
			severity: "warning",
			code: "voice-dense",
			message: `Narration fills ${Math.round((totalSpokenMs / outputDurationMs) * 100)}% of the video — add a short breath between sections`,
		});
	}

	return findings;
}

/** Dry-run voice summary (reports exact synthesized durations & word counts without false wall-clock overlap checks). */
export function formatDryRunVoiceSummary(cues: VoiceCue[]): string {
	if (cues.length === 0) return "";
	const totalSpokenMs = cues.reduce((s, c) => s + c.durationMs, 0);
	const lines: string[] = [
		`Voiceover (dry-run, cache warmed): ${cues.length} cues, ${(totalSpokenMs / 1000).toFixed(1)}s spoken`,
	];
	let longCues = 0;
	for (const cue of cues) {
		const words = cue.text.trim().split(/\s+/).filter(Boolean).length;
		if (words > 28) longCues++;
		lines.push(`  ${cue.id} (${(cue.durationMs / 1000).toFixed(1)}s, ${words} words): "${cue.text}"`);
	}
	if (longCues > 0) {
		lines.push(`  [warning] ${longCues} cue(s) exceed 28 words — consider splitting into shorter beats`);
	}
	return lines.join("\n");
}

/** Human- and agent-readable summary of voice cues and sync lint findings. */
export function formatVoiceSummary(
	cues: VoiceCue[],
	outputDurationMs: number,
	trims: TrimRegion[] = [],
	speeds: SpeedRegion[] = [],
	frameRate?: number,
): string {
	if (cues.length === 0) return "";
	const findings = lintVoiceCues(cues, outputDurationMs, trims, speeds, frameRate);
	const totalSpokenMs = cues.reduce((s, c) => s + c.durationMs, 0);
	const pct = outputDurationMs > 0 ? Math.round((totalSpokenMs / outputDurationMs) * 100) : 0;
	const lines: string[] = [
		`Voiceover: ${cues.length} cues, ${(totalSpokenMs / 1000).toFixed(1)}s spoken / ${(outputDurationMs / 1000).toFixed(1)}s video (${pct}%)`,
	];
	for (const cue of cues) {
		const outStart = Math.max(0, Math.round(sourceToOutputMs(cue.startMs, trims, speeds, frameRate)));
		const act = cue.actionDurationMs !== undefined ? ` [actions ${(cue.actionDurationMs / 1000).toFixed(1)}s]` : "";
		lines.push(
			`  ${cue.id} ${(outStart / 1000).toFixed(1)}s–${((outStart + cue.durationMs) / 1000).toFixed(1)}s (${(cue.durationMs / 1000).toFixed(1)}s)${act}: "${cue.text}"`,
		);
	}
	if (findings.length === 0) {
		lines.push("  voice lint: 0 errors, 0 warnings");
	} else {
		const errs = findings.filter((f) => f.severity === "error").length;
		const warns = findings.length - errs;
		lines.push(`  voice lint: ${errs} error(s), ${warns} warning(s)`);
		for (const f of findings) lines.push(`    [${f.severity}] ${f.code}: ${f.message}`);
	}
	return lines.join("\n");
}
