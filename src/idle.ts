/**
 * "Trim idle": finds stretches where nothing happens (no action in progress, no cursor
 * motion, no caption, no zoom transition, no burst of visual change) and cuts them down
 * with OpenScreen trim regions, or speeds them up with speed regions.
 * Also maps recording times to output times through those regions.
 */
import type { ActionRecord, Caption, CursorSample, SpeedRegion, TrimRegion, VoiceCue, ZoomRegion } from "./types.ts";

export interface IdleOptions {
	/** Idle stretches shorter than this are left alone. */
	minMs: number;
	/** How much of each idle stretch to keep (split evenly before/after the cut). */
	keepMs: number;
	/** `trim` cuts the stretch, `speed` plays it faster. */
	mode: "trim" | "speed";
	/** Playback speed for `mode: "speed"` (OpenScreen allows 0.1-16). */
	speed: number;
	/** Ignore raw screencast frame bursts (useful for apps with continuous rAF / WebGL / spinners). */
	ignoreFrames?: boolean;
}

export const DEFAULT_IDLE_OPTIONS: IdleOptions = {
	minMs: 1200,
	keepMs: 600,
	mode: "trim",
	speed: 3,
	ignoreFrames: false,
};

/** OpenScreen zoom envelope (constants.ts TRANSITION_WINDOW_MS / ZOOM_IN_TRANSITION_WINDOW_MS). */
const ZOOM_IN_BEFORE_MS = 1022;
const ZOOM_IN_AFTER_MS = 500;
const ZOOM_OUT_AFTER_MS = 1016;

type Interval = [number, number];

export function mergeIntervals(list: Interval[]): Interval[] {
	const sorted = list.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
	const out: Interval[] = [];
	for (const iv of sorted) {
		const last = out[out.length - 1];
		if (last && iv[0] <= last[1]) last[1] = Math.max(last[1], iv[1]);
		else out.push([iv[0], iv[1]]);
	}
	return out;
}

export interface IdleInput {
	durationMs: number;
	actions: ActionRecord[];
	captions: Caption[];
	voiceCues?: VoiceCue[];
	samples: CursorSample[];
	zoomRegions: ZoomRegion[];
	/** Screencast frame times; bursts of frames (animation, page load) count as activity. */
	frameTimes?: number[];
}

/** Busy intervals of a recording (anything a viewer should see at normal speed). */
export function busyIntervals(input: IdleInput, opts: { ignoreFrames?: boolean } = {}): Interval[] {
	const busy: Interval[] = [];
	for (const a of input.actions) {
		if (a.kind === "pause" || a.kind === "caption" || a.kind === "say" || a.kind === "blur") continue;
		busy.push([a.startMs - 150, a.endMs + 250]);
	}
	for (const c of input.captions) busy.push([c.startMs - 200, c.endMs + 200]);
	for (const v of input.voiceCues ?? []) busy.push([v.startMs - 150, v.endMs + 250]);
	for (const z of input.zoomRegions) {
		busy.push([z.startMs - ZOOM_IN_BEFORE_MS, z.startMs + ZOOM_IN_AFTER_MS]);
		busy.push([z.endMs - 100, z.endMs + ZOOM_OUT_AFTER_MS]);
	}
	const s = input.samples;
	for (let i = 1; i < s.length; i++) {
		const moved = Math.abs(s[i].cx - s[i - 1].cx) + Math.abs(s[i].cy - s[i - 1].cy) > 1e-4;
		if (moved || s[i].interactionType !== "move") busy.push([s[i - 1].timeMs - 100, s[i].timeMs + 150]);
	}
	if (!opts.ignoreFrames) {
		// >= 3 frames within 300 ms: something animates or paints.
		const f = input.frameTimes ?? [];
		for (let i = 2; i < f.length; i++) {
			if (f[i] - f[i - 2] <= 300) busy.push([f[i - 2] - 100, f[i] + 200]);
		}
	}
	return mergeIntervals(busy);
}

/** Idle stretches (complement of the busy intervals) longer than `minMs`. */
export function idleIntervals(
	input: IdleInput,
	minMs = DEFAULT_IDLE_OPTIONS.minMs,
	opts: { ignoreFrames?: boolean } = {},
): Interval[] {
	const busy = busyIntervals(input, opts);
	const out: Interval[] = [];
	let cursor = 0;
	for (const [a, b] of busy) {
		if (a - cursor >= minMs) out.push([cursor, a]);
		cursor = Math.max(cursor, b);
	}
	if (input.durationMs - cursor >= minMs) out.push([cursor, input.durationMs]);
	return out;
}

export function deriveIdleRegions(
	input: IdleInput,
	partial: Partial<IdleOptions> = {},
): { trimRegions: TrimRegion[]; speedRegions: SpeedRegion[] } {
	const opts = { ...DEFAULT_IDLE_OPTIONS, ...partial };
	const half = opts.keepMs / 2;
	const cuts = idleIntervals(input, Math.max(opts.minMs, opts.keepMs + 100), { ignoreFrames: opts.ignoreFrames })
		// keep the final hold (zoom-out, last frame) a bit longer than other stretches, and snap
		// cuts onto a 100 ms grid (start up, end down) so kept parts are exact whole frames at
		// 10, 20, 30 and 60 fps.
		.map(([a, b]) => {
			const tailKeep = b >= input.durationMs ? Math.max(half, 900) : half;
			const start = Math.ceil((a + half) / 100) * 100;
			const end = Math.floor((b - tailKeep) / 100) * 100;
			return [start, end] as Interval;
		})
		.filter(([a, b]) => b - a >= 100);
	if (opts.mode === "speed") {
		const speed = Math.round(Math.min(16, Math.max(0.1, opts.speed)) * 100) / 100;
		return {
			trimRegions: [],
			speedRegions: cuts.map(([a, b], i) => ({ id: `speed-${i + 1}`, startMs: a, endMs: b, speed })),
		};
	}
	return {
		trimRegions: cuts.map(([a, b], i) => ({ id: `trim-${i + 1}`, startMs: a, endMs: b })),
		speedRegions: [],
	};
}

/** Matches OpenScreen streamingDecoder.ts EPSILON_SEC (1 ms). */
const EXPORTER_EPSILON_SEC = 0.001;

/**
 * Splits `[0, limitMs]` into the exact kept + speed-adjusted segments that OpenScreen's
 * `StreamingVideoDecoder` renders.
 */
function exporterSegments(
	limitMs: number,
	trims: TrimRegion[],
	speeds: SpeedRegion[],
): Array<{ startMs: number; endMs: number; speed: number }> {
	const kept: Array<{ startMs: number; endMs: number }> = [];
	if (trims.length === 0) {
		if (limitMs > 0) kept.push({ startMs: 0, endMs: limitMs });
	} else {
		const sorted = [...trims].sort((a, b) => a.startMs - b.startMs);
		let cursor = 0;
		for (const trim of sorted) {
			if (cursor < trim.startMs) kept.push({ startMs: cursor, endMs: trim.startMs });
			cursor = Math.max(cursor, trim.endMs);
		}
		if (cursor < limitMs) kept.push({ startMs: cursor, endMs: limitMs });
	}
	if (speeds.length === 0) return kept.map((s) => ({ ...s, speed: 1 }));
	const out: Array<{ startMs: number; endMs: number; speed: number }> = [];
	for (const seg of kept) {
		const overlapping = speeds
			.filter((sr) => sr.startMs < seg.endMs && sr.endMs > seg.startMs)
			.sort((a, b) => a.startMs - b.startMs);
		if (overlapping.length === 0) {
			out.push({ ...seg, speed: 1 });
			continue;
		}
		let cursor = seg.startMs;
		for (const sr of overlapping) {
			const srStart = Math.max(sr.startMs, seg.startMs);
			const srEnd = Math.min(sr.endMs, seg.endMs);
			if (cursor < srStart) out.push({ startMs: cursor, endMs: srStart, speed: 1 });
			out.push({ startMs: srStart, endMs: srEnd, speed: sr.speed });
			cursor = srEnd;
		}
		if (cursor < seg.endMs) out.push({ startMs: cursor, endMs: seg.endMs, speed: 1 });
	}
	return out.filter((s) => s.endMs - s.startMs > 0.1);
}

/**
 * Maps a recording time (ms) to the rendered output's time (ms) through trim and speed
 * regions. Times inside a trimmed range map to the cut point. When `fps` is given, rounds each
 * completed segment up to whole frames to match OpenScreen's `StreamingVideoDecoder`.
 */
export function sourceToOutputMs(
	t: number,
	trims: TrimRegion[] = [],
	speeds: SpeedRegion[] = [],
	fps?: number,
): number {
	if (fps && fps > 0 && (trims.length > 0 || speeds.length > 0)) {
		if (t <= 0) return 0;
		const limit = Math.max(t + 1, ...trims.map((r) => r.endMs), ...speeds.map((r) => r.endMs));
		const segs = exporterSegments(limit, trims, speeds);
		let outMs = 0;
		for (const seg of segs) {
			if (t <= seg.startMs) return outMs;
			if (t < seg.endMs) return outMs + (t - seg.startMs) / seg.speed;
			const segDurSec = (seg.endMs - seg.startMs) / 1000 - EXPORTER_EPSILON_SEC;
			const segFrames = Math.max(0, Math.ceil((segDurSec / seg.speed) * fps));
			outMs += (segFrames * 1000) / fps;
		}
		return outMs;
	}
	let out = t;
	for (const r of trims) {
		if (t >= r.endMs) out -= r.endMs - r.startMs;
		else if (t > r.startMs) out -= t - r.startMs;
	}
	for (const r of speeds) {
		// Overlap with trims is not modelled (demoreel never writes both).
		const covered = Math.max(0, Math.min(t, r.endMs) - r.startMs);
		out -= covered - covered / r.speed;
	}
	return out;
}
