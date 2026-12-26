/**
 * 3D stages: shows one or more recordings on devices in a small studio, filmed by a moving camera.
 *
 *   stage file / scenario.stage -> loadScreens (record or reuse) -> planStage (times, camera path,
 *   captions, marks; pure) -> renderer/stage.ts (three.js + OpenScreen's FrameRenderer per screen)
 *   -> ffmpeg audio mux
 */
import fs from "node:fs";
import path from "node:path";
import { type Timeline, readTimeline } from "./compose.ts";
import { DemoreelError, ffprobeBin, type GpuMode, run } from "./env.ts";
import { mergeIntervals, sourceToOutputMs } from "./idle.ts";
import { clipUnit, DEFAULT_CROP, DEPTH_SCALES, type NormRect, stageLayout, type StageLayout } from "./layout.ts";
import { loadModule, loadScenario } from "./load.ts";
import { type MarkRegion, type Marks, placeCaptions, type TargetRect } from "./marks.ts";
import { type MusicInput, muxAudioTracks, normalizeMusicConfig, resolveMusicTrack } from "./music.ts";
import {
	arrowAnnotations,
	blurAnnotations,
	captionAnnotations,
	captionRect,
	DEFAULT_LOOK,
	imageAnnotations,
	keycapAnnotations,
	type LookOptions,
} from "./project.ts";
import { recordScenario } from "./record.ts";
import { type CursorStyle, withRendererPage } from "./render.ts";
import { sendFile } from "./server.ts";
import { probeDuration } from "./sheet.ts";
import {
	type CameraKey,
	cameraPath,
	cameraPosition,
	DEVICES,
	devicePoints,
	type DeviceFrame,
	frameView,
	magnification,
	type Placement,
	pointOnScreen,
	project,
	screenPlane,
	screenSize,
	screenView,
	type Vec3,
	type View,
} from "./stage-camera.ts";
import { parseStage, type StageCue, type StageMoment, type StageSpec, STAGE_SCHEMA_URL } from "./stage-spec.ts";
import { lintVoiceCues } from "./voice.ts";
import type { ActionRecord, Box, Caption, CursorSample, SpeedRegion, TrimRegion, VoiceCue } from "./types.ts";

/** What a screen shows, loaded from disk. */
export interface LoadedScreen {
	kind: "recording" | "video" | "image";
	/** The media file. */
	file: string;
	width: number;
	height: number;
	/** Media duration before trims (0 for images). */
	durationMs: number;
	/** Only for demoreel recordings. */
	dir?: string;
	timeline?: Timeline;
	samples?: CursorSample[];
}

/** One screen as the renderer needs it. */
export interface PlannedScreen {
	id: string;
	kind: LoadedScreen["kind"];
	placement: Placement;
	gloss: number;
	startMs: number;
	/** Size to draw the content at: the source size, or less if the camera never gets close. */
	content: { width: number; height: number };
	trimRegions: TrimRegion[];
	speedRegions: SpeedRegion[];
	samples: CursorSample[];
	/** Recording times in which the content can change; outside of them frames repeat (null: unknown). */
	changes: [number, number][] | null;
	cursor: Required<CursorStyle>;
	annotations: unknown[];
}

/** Everything the renderer needs: no decisions left, one camera pose per frame. */
export interface StagePlan {
	width: number;
	height: number;
	fps: number;
	frames: number;
	background: string;
	reflection: number;
	screens: PlannedScreen[];
	/** Camera position and target per frame: [x, y, z, tx, ty, tz]. */
	camera: number[][];
	/** Flat overlays in output coordinates and stage time: captions, keycaps, watermark. */
	overlays: unknown[];
}

export interface PlannedStage {
	plan: StagePlan;
	marks: Marks;
	durationMs: number;
	/** Voice cues on the stage clock, with absolute audio paths. */
	voiceCues: VoiceCue[];
	music?: MusicInput;
	warnings: string[];
}

/** The video goes on at least this long after the last camera cue, so the move can finish. */
const CLOSING_MS = 2100;
const IMAGE_MS = 5000;
/** The camera leaves this long before a labelled action, so it has arrived when it happens. */
const CUE_LEAD_MS = 1000;
const ZOOM_LEAD_MS = 700;
/** A view shorter than this is not worth a camera move. */
const MIN_VIEW_MS = 600;
/** Largest magnification of a recording that still looks sharp. */
const SHARP = 1.3;

const r4 = (v: number) => Math.round(v * 1e4) / 1e4;
const even = (v: number) => Math.max(2, Math.round(v / 2) * 2);

/** Plans a stage: pure, so the camera, timing and marks are testable without a browser. */
export function planStage(spec: StageSpec, loaded: Record<string, LoadedScreen>, fps = 30): PlannedStage {
	const { width, height } = { width: 1920, height: 1080, ...spec.size };
	const aspect = width / height;
	const warnings: string[] = [];
	const ids = Object.keys(spec.screens);

	// --- Placement -----------------------------------------------------------------------------
	const frames = Object.fromEntries(
		ids.map((id) => {
			const f = spec.screens[id].frame ?? "auto";
			return [id, f === "auto" ? (loaded[id].height > loaded[id].width ? "phone" : "laptop") : f] as [
				string,
				DeviceFrame,
			];
		}),
	);
	const placements = arrange(spec, loaded, frames);
	const planes = Object.fromEntries(ids.map((id) => [id, screenPlane(placements[id])]));

	// --- Clock ---------------------------------------------------------------------------------
	const regions = (id: string) => {
		const tl = loaded[id].timeline;
		return [tl?.trimRegions ?? [], tl?.speedRegions ?? []] as const;
	};
	const starts: Record<string, number> = {};
	const toStage = (id: string, ms: number) => startOf(id) + sourceToOutputMs(ms, ...regions(id));
	const endOf = (id: string) => toStage(id, loaded[id].durationMs);
	const pending = new Set<string>();
	function startOf(id: string): number {
		if (starts[id] !== undefined) return starts[id];
		if (pending.has(id)) throw new DemoreelError(`screens.${id}.startAt depends on itself`);
		pending.add(id);
		const s = spec.screens[id];
		if (s.startAt === "end")
			throw new DemoreelError(`screens.${id}.startAt: "end" is the end of the video; use "<screen>:end"`);
		const at = s.startAt === undefined ? 0 : momentMs(s.startAt, "done", `screens.${id}.startAt`, id);
		pending.delete(id);
		starts[id] = Math.max(0, at + (s.startOffset ?? 0));
		return starts[id];
	}

	const labelOf = (a: ActionRecord) => a.label ?? a.text;
	function findAction(label: string, where: string, screens: string[]): { id: string; action: ActionRecord } {
		const hits = screens.flatMap((id) => {
			const action = loaded[id].timeline?.actions.find((a) => labelOf(a) === label);
			return action ? [{ id, action }] : [];
		});
		if (hits.length === 1) return hits[0];
		if (hits.length > 1) {
			throw new DemoreelError(
				`${where}: "${label}" exists on ${hits.map((h) => h.id).join(" and ")}`,
				`write "${hits[0].id}:${label}"`,
			);
		}
		const known = screens.flatMap((id) =>
			(loaded[id].timeline?.actions ?? []).flatMap((a) => (labelOf(a) ? [`"${id}:${labelOf(a)}"`] : [])),
		);
		throw new DemoreelError(
			`${where}: no recorded action is labelled "${label}"`,
			known.length
				? `known: ${[...new Set(known)].join(", ")}`
				: 'label actions in the scenario: scene.click("#add", { label: "add task" })',
		);
	}
	/** Splits "<screen>:<rest>". */
	const scoped = (s: string): [string | undefined, string] => {
		const i = s.indexOf(":");
		return i > 0 && ids.includes(s.slice(0, i)) ? [s.slice(0, i), s.slice(i + 1)] : [undefined, s];
	};
	function momentMs(at: StageMoment, when: "arrive" | "done", where: string, self?: string): number {
		if (typeof at === "number") return at;
		if (at === "end") return contentEnd();
		const [id, rest] = scoped(at);
		if (id && rest === "start") return startOf(id);
		if (id && rest === "end") return endOf(id);
		const hit = findAction(rest, where, id ? [id] : ids.filter((x) => x !== self));
		return toStage(hit.id, when === "done" ? hit.action.endMs : hit.action.arriveMs);
	}
	function contentEnd() {
		const moving = ids.filter((id) => loaded[id].kind !== "image");
		return moving.length ? Math.max(...moving.map(endOf)) : IMAGE_MS;
	}

	// --- Camera --------------------------------------------------------------------------------
	const everything = ids.flatMap((id) => devicePoints(placements[id]));
	const uvOf = (id: string, b: Box) => {
		const vp = loaded[id].timeline?.viewport ?? loaded[id];
		return { u: (b.x + b.width / 2) / vp.width, v: (b.y + b.height / 2) / vp.height };
	};
	/** Looks from the outside in, so a neighbour doesn't stand in the way. */
	const sideOf = (id: string) => (planes[id].center[0] > 0.2 ? 1 : -1);
	const isAuto = spec.camera === undefined || spec.camera === "auto";
	const cues = isAuto ? autoCues() : (spec.camera as StageCue[]);

	function autoCues(): StageCue[] {
		const order = [...ids].sort((a, b) => startOf(a) - startOf(b));
		const end: StageCue = { at: "end", offset: -Math.min(500, contentEnd() * 0.1), focus: "all", yaw: 14, pitch: 8 };
		const opening: StageCue = { at: 0, focus: "all", yaw: -18, pitch: 11 };
		const together = order.length > 1 && startOf(order[order.length - 1]) - startOf(order[0]) < 500;
		// Several screens playing at once: stay wide, there is no single subject.
		if (together) return [opening, { ...end, offset: -Math.round(contentEnd() / 2) }, end];
		return [
			opening,
			...order.map((id, i): StageCue => {
				// The opening shot stands for a moment, but leaves the first screen its turn.
				const next = order[1] === undefined ? contentEnd() : startOf(order[1]);
				return { at: i === 0 ? Math.min(startOf(id) + 1200, next * 0.4) : startOf(id), focus: id, follow: true };
			}),
			end,
		];
	}

	const keys: CameraKey[] = [];
	const spans: { startMs: number; label: string }[] = [];
	const closeUps: { key: CameraKey; at: Vec3; id: string }[] = [];
	const timed = cues
		.map((cue, i) => {
			const where = `camera[${i}]`;
			const label = typeof cue.at === "string" && cue.at !== "end" && !/:(start|end)$/.test(cue.at);
			const at = momentMs(cue.at, "arrive", `${where}.at`) - (label ? CUE_LEAD_MS : 0) + (cue.offset ?? 0);
			return { cue, where, atMs: Math.max(0, at) };
		})
		.sort((a, b) => a.atMs - b.atMs);
	const lastCue = timed[timed.length - 1].atMs;
	const durationMs = spec.durationMs ?? Math.max(contentEnd(), lastCue + CLOSING_MS);

	const push = (atMs: number, view: View, label: string, closeUp?: { id: string; at: Vec3 }) => {
		const key = { atMs, view };
		keys.push(key);
		spans.push({ startMs: atMs, label });
		if (closeUp) closeUps.push({ key, ...closeUp });
	};
	timed.forEach(({ cue, where, atMs }, i) => {
		const until = timed[i + 1]?.atMs ?? durationMs;
		let focus = cue.focus;
		if (focus !== undefined && focus !== "all" && !ids.includes(focus)) {
			throw new DemoreelError(`${where}.focus: unknown screen "${focus}"`, `use "all" or one of: ${ids.join(", ")}`);
		}
		let uv: { u: number; v: number } | undefined;
		if (cue.target !== undefined) {
			const [id, label] = scoped(cue.target);
			const hit = findAction(label, `${where}.target`, id ? [id] : focus && focus !== "all" ? [focus] : ids);
			const box = hit.action.zoomBox ?? hit.action.box;
			if (!box) throw new DemoreelError(`${where}.target: "${label}" has no element to look at`);
			focus = hit.id;
			uv = uvOf(hit.id, box);
		}
		if (focus === undefined && typeof cue.at === "string" && cue.at !== "end") {
			focus = scoped(cue.at)[0] ?? findAction(cue.at, `${where}.at`, ids).id;
		}
		if (focus === undefined || focus === "all") {
			if (cue.follow) throw new DemoreelError(`${where}.follow needs a screen`, `add focus: "${ids[0]}"`);
			const view = frameView(everything, cue.yaw ?? -18, cue.pitch ?? 10, aspect);
			push(atMs, { ...view, distance: view.distance / (cue.zoom ?? 1) }, "camera all");
			return;
		}
		const id = focus;
		const plane = planes[id];
		const yaw = cue.yaw ?? (uv ? 8 : 14) * sideOf(id);
		const pitch = cue.pitch ?? 3;
		const zoom = cue.zoom ?? (uv ? 1.8 : 1);
		const base = screenView(plane, { ...uv, yaw, pitch, zoom }, aspect);
		push(atMs, base, `camera ${id}${cue.target ? ` ${cue.target}` : ""}`, {
			id,
			at: uv ? pointOnScreen(plane, uv.u, uv.v) : plane.center,
		});
		if (!cue.follow) return;
		// Close-ups in order, each starting a little before its action, but not before the previous one is done.
		let from = atMs;
		const views = closeViews(loaded[id]).flatMap((z) => {
			const endMs = Math.min(until, toStage(id, z.endMs));
			const startMs = Math.max(from, toStage(id, z.startMs) - ZOOM_LEAD_MS);
			if (toStage(id, z.startMs) >= until || endMs - startMs < MIN_VIEW_MS) return [];
			from = Math.max(startMs + MIN_VIEW_MS, toStage(id, z.doneMs));
			return [{ z, startMs, endMs }];
		});
		views.forEach(({ z, startMs, endMs }, n) => {
			// Aim a little towards the middle of the screen: more context, less empty studio.
			const u = z.u + (0.5 - z.u) * 0.2;
			const v = z.v + (0.5 - z.v) * 0.2;
			const point = pointOnScreen(plane, u, v);
			const view = screenView(plane, { u, v, yaw: yaw * 0.6, pitch, zoom: zoom * z.zoom }, aspect);
			// Don't go closer on its own than the recording stays sharp.
			const tooClose = magnification(view, point, plane, loaded[id].width, height) / SHARP;
			if (tooClose > 1) view.distance = Math.min(view.distance * tooClose, Math.max(base.distance, view.distance));
			push(startMs, view, `camera ${id} ${z.label}`, { id, at: point });
			// Step back only if there is time for it before the next view.
			const next = views[n + 1]?.startMs ?? until;
			if (next - endMs >= MIN_VIEW_MS) push(endMs, base, `camera ${id}`);
		});
	});

	const frameCount = Math.max(1, Math.round((durationMs / 1000) * fps));
	const track = cameraPath(keys, frameCount, fps, spec.drift ?? 1);
	const viewAt = (ms: number) => track[Math.min(track.length - 1, Math.max(0, Math.round((ms / 1000) * fps)))];

	// --- Sharpness -----------------------------------------------------------------------------
	for (const { key, at, id } of closeUps) {
		if (loaded[id].kind === "image") continue;
		const m = magnification(key.view, at, planes[id], loaded[id].width, height);
		if (m > SHARP + 0.05 && !warnings.some((w) => w.includes(`"${id}"`))) {
			const need = even(loaded[id].width * m);
			warnings.push(
				`"${id}" is magnified ${m.toFixed(1)}x at ${(key.atMs / 1000).toFixed(1)}s and will look soft: record it larger ` +
					`(viewport about ${need}x${even((need * loaded[id].height) / loaded[id].width)} with a higher cssZoom) or lower the camera zoom`,
			);
		}
	}
	const contentSize = (id: string) => {
		const { width: w, height: h } = loaded[id];
		let closest = 0;
		for (let f = 0; f < track.length; f += 5) {
			for (const [u, v] of [
				[0.5, 0.5],
				[0.1, 0.1],
				[0.9, 0.1],
				[0.1, 0.9],
				[0.9, 0.9],
			]) {
				const p = pointOnScreen(planes[id], u, v);
				const at = project(track[f], aspect, p);
				if (at && at.x > -0.3 && at.x < 1.3 && at.y > -0.3 && at.y < 1.3)
					closest = Math.max(closest, magnification(track[f], p, planes[id], w, height));
			}
			const aim = magnification(track[f], track[f].target, planes[id], w, height);
			if (Number.isFinite(aim)) closest = Math.max(closest, Math.min(aim, 1));
		}
		// Oversample: the texture is filtered again when it is projected.
		const scale = Math.min(1, closest * 1.5);
		return scale > 0.8
			? { width: w, height: h }
			: { width: even(w * Math.max(0.1, scale)), height: even(h * Math.max(0.1, scale)) };
	};

	// --- Projected targets, captions and marks -------------------------------------------------
	const projectedPoint = (id: string, x: number, y: number, ms: number) => {
		const vp = loaded[id].timeline?.viewport ?? loaded[id];
		return project(viewAt(ms), aspect, pointOnScreen(planes[id], x / vp.width, y / vp.height));
	};
	const projected = (id: string, b: Box, ms: number): NormRect | null => {
		const corners = [
			[b.x, b.y],
			[b.x + b.width, b.y],
			[b.x, b.y + b.height],
			[b.x + b.width, b.y + b.height],
		].map(([x, y]) => projectedPoint(id, x, y, ms));
		if (corners.some((c) => c === null)) return null;
		const xs = corners.map((c) => (c as { x: number }).x);
		const ys = corners.map((c) => (c as { y: number }).y);
		const x = Math.min(...xs);
		const y = Math.min(...ys);
		return clipUnit({ x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y });
	};
	const endS = durationMs / 1000;
	const sec = (ms: number) => Math.round(Math.min(endS, Math.max(0, ms / 1000)) * 1000) / 1000;
	const box = (r: NormRect) => ({ x: r4(r.x), y: r4(r.y), w: r4(r.w), h: r4(r.h) });
	const prefix = (id: string) => (ids.length > 1 ? `${id}: ` : "");
	const marks: Marks = { points: [], regions: [], spans: [] };
	const targets: TargetRect[] = [];
	for (const id of ids) {
		for (const a of loaded[id].timeline?.actions ?? []) {
			if (!a.box || ["zoom", "blur", "image"].includes(a.kind)) continue;
			const startMs = toStage(id, a.kind === "highlight" ? a.startMs : a.arriveMs);
			const endMs = toStage(id, a.endMs);
			const label = `${prefix(id)}${a.kind}${a.label ? ` ${a.label}` : a.text ? ` "${a.text}"` : ""}`;
			const rect = projected(id, a.box, Math.min(endMs, startMs + 300));
			const kind = a.kind === "highlight" || a.kind === "arrow" ? a.kind : "target";
			if (rect) {
				marks.regions.push({ start: sec(startMs), end: Math.max(sec(startMs), sec(endMs)), ...box(rect), label, kind });
				targets.push({ action: a, startMs, endMs, rect });
			} else if (a.kind === "click" && startMs < durationMs) {
				warnings.push(`the ${label} at ${(startMs / 1000).toFixed(1)}s happens outside the picture`);
			}
			if (a.point && (a.kind === "click" || a.kind === "select" || a.kind === "type")) {
				const t = a.kind === "type" ? startMs : endMs;
				const p = projectedPoint(id, a.point.x, a.point.y, t);
				if (p && p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1 && t <= durationMs)
					marks.points.push({ t: sec(t), x: r4(p.x), y: r4(p.y), label, kind: a.kind });
			}
		}
	}

	const overlays: unknown[] = [];
	const captions: (Caption & { look: LookOptions })[] = [];
	const voiceCues: VoiceCue[] = [];
	let watermarked = false;
	for (const id of ids) {
		const { timeline: tl, dir } = loaded[id];
		if (!tl || !dir) continue;
		const look = { ...DEFAULT_LOOK, ...tl.options?.look };
		if (look.crop) warnings.push(`"${id}": look.crop is ignored on a stage`);
		captions.push(
			...tl.captions.map((c) => ({ ...c, startMs: toStage(id, c.startMs), endMs: toStage(id, c.endMs), look })),
		);
		overlays.push(
			...keycapAnnotations(
				tl.actions.map((a) => ({ ...a, startMs: toStage(id, a.startMs) })),
				look,
				overlays.length + 1,
			),
		);
		if (look.watermark && !watermarked) {
			watermarked = true;
			overlays.push(...imageAnnotations([], { durationMs, baseDir: dir, watermark: look.watermark, startZIndex: 0 }));
		}
		for (const v of tl.voiceCues ?? []) {
			const startMs = toStage(id, v.startMs);
			const cue = {
				...v,
				id: `${prefix(id)}${v.id}`,
				startMs,
				endMs: startMs + v.durationMs,
				audioFile: path.resolve(dir, v.audioFile),
			};
			voiceCues.push(cue);
			marks.regions.push({ start: sec(startMs), end: sec(cue.endMs), label: `${cue.id}: ${v.text}`, kind: "voice" });
		}
	}
	voiceCues.sort((a, b) => a.startMs - b.startMs);
	(spec.captions ?? []).forEach((c, i) => {
		const startMs = Math.max(0, momentMs(c.at, "arrive", `captions[${i}].at`) + (c.offset ?? 0));
		captions.push({
			text: c.text,
			startMs,
			endMs: Math.min(durationMs, startMs + (c.duration ?? 3000)),
			look: DEFAULT_LOOK,
		});
	});
	// All captions share two slots (bottom, top), so they are placed together.
	for (const c of placeCaptions(captions, targets, (c) => (c as (typeof captions)[number]).look.captionPosition)) {
		overlays.push(...captionAnnotations([c], (c as (typeof captions)[number]).look, overlays.length + 1));
		const box = captionRect(c.position);
		const at = { x: box.x / 100, y: box.y / 100, w: box.width / 100, h: box.height / 100 };
		marks.spans.push({ start: sec(c.startMs), end: sec(c.endMs), label: c.text, kind: "caption", ...at });
	}
	spans.forEach((s, i) => {
		const region: MarkRegion = {
			start: sec(s.startMs),
			end: sec(spans[i + 1]?.startMs ?? durationMs),
			label: s.label,
			kind: "camera",
		};
		if ((region.end as number) > (region.start as number)) marks.regions.push(region);
	});
	marks.points.sort((a, b) => a.t - b.t);
	marks.regions.sort((a, b) => a.start - b.start);
	marks.spans.sort((a, b) => a.start - b.start);

	// --- Screens -------------------------------------------------------------------------------
	const screens = ids.map((id): PlannedScreen => {
		const l = loaded[id];
		const s = spec.screens[id];
		const [trimRegions, speedRegions] = regions(id);
		const tl = l.timeline;
		const style = tl?.options?.cursor;
		const showCursor = s.cursor ?? ((style?.show ?? true) && frames[id] !== "phone");
		const viewport = tl?.viewport ?? { width: l.width, height: l.height };
		const layout = stageLayout(viewport, { padding: 0, aspectRatio: "native" });
		// A scenario made for the stage gives its rectangles in percent of the recording, others in percent of the flat picture.
		const flat = tl?.options?.stage ? null : stageLayout(viewport, { ...DEFAULT_LOOK, ...tl?.options?.look });
		const blurs = (tl?.blurs ?? []).flatMap((b) => {
			if (!flat || !b.rect || b.mode === "dom") return [b];
			if (tl!.zoomRegions.some((z) => z.startMs <= b.startMs && b.startMs <= z.endMs)) {
				warnings.push(
					`"${id}": the blur at ${(b.startMs / 1000).toFixed(1)}s is a rectangle placed during a zoom, a stage may show ` +
						"other parts below it: blur an element instead",
				);
			}
			const r = rectOnRecording(b.rect, flat);
			const cut = clipUnit({ x: r.x / 100, y: r.y / 100, w: r.width / 100, h: r.height / 100 });
			return cut ? [{ ...b, rect: { x: cut.x * 100, y: cut.y * 100, width: cut.w * 100, height: cut.h * 100 } }] : [];
		});
		const images = (tl?.images ?? []).map((img) =>
			flat ? { ...img, ...moveInside(rectOnRecording(img, flat)) } : img,
		);
		const arrows = (tl?.arrows ?? []).map((a) =>
			flat && a.rect ? { ...a, rect: moveInside(rectOnRecording(a.rect, flat)) } : a,
		);
		const annotations = [
			...blurAnnotations(blurs, { viewport, layout, durationMs: l.durationMs }),
			...(images.length ? imageAnnotations(images, { durationMs: l.durationMs, baseDir: l.dir }) : []),
			...arrowAnnotations(arrows, { viewport, layout, startZIndex: 100 }),
		];
		return {
			id,
			kind: l.kind,
			placement: placements[id],
			gloss: s.gloss ?? 0.5,
			startMs: startOf(id),
			content: contentSize(id),
			trimRegions,
			speedRegions,
			samples: l.samples ?? [],
			changes: tl ? changeIntervals(tl, showCursor ? (l.samples ?? []) : [], annotations) : null,
			cursor: {
				// OpenScreen's scale is in source pixels: keep the size it has on a 1920 px recording.
				size: ((style?.size ?? 3) * l.width) / 1920,
				smoothing: style?.smoothing ?? 0.67,
				motionBlur: style?.motionBlur ?? 0.35,
				clickBounce: style?.clickBounce ?? 2.5,
				show: showCursor && Boolean(l.samples?.length),
			},
			annotations,
		};
	});

	const background = spec.background ?? "dark";
	return {
		plan: {
			width: even(width),
			height: even(height),
			fps,
			frames: frameCount,
			background,
			reflection: spec.reflection ?? (background === "light" ? 0.08 : 0.16),
			screens,
			camera: track.map((v) => [...cameraPosition(v), ...v.target].map(r4)),
			overlays,
		},
		marks,
		durationMs,
		voiceCues,
		music: (spec.music as MusicInput | undefined) ?? ids.map((id) => loaded[id].timeline?.options?.music).find(Boolean),
		warnings,
	};
}

type PercentRect = { x: number; y: number; width: number; height: number };

/** A rectangle in percent of the flat picture, with its padding and crop, in percent of the recording: the same place on it. */
function rectOnRecording(
	{ x, y, width, height }: PercentRect,
	{ video, crop = DEFAULT_CROP }: StageLayout,
): PercentRect {
	return {
		x: ((x / 100 - video.x) / video.w) * crop.width * 100 + crop.x * 100,
		y: ((y / 100 - video.y) / video.h) * crop.height * 100 + crop.y * 100,
		width: (width / video.w) * crop.width,
		height: (height / video.h) * crop.height,
	};
}

/** Moves an overlay that stood in the padding of the flat picture onto the screen. */
function moveInside(r: PercentRect): PercentRect {
	const width = Math.min(100, r.width);
	const height = Math.min(100, r.height);
	return {
		x: Math.max(0, Math.min(100 - width, r.x)),
		y: Math.max(0, Math.min(100 - height, r.y)),
		width,
		height,
	};
}

/** Lines the devices up from left to right, turned towards the audience; phones stand in front. */
function arrange(
	spec: StageSpec,
	loaded: Record<string, LoadedScreen>,
	frames: Record<string, DeviceFrame>,
): Record<string, Placement> {
	const ids = Object.keys(spec.screens);
	const sizes = ids.map((id) => screenSize(frames[id], loaded[id].width / loaded[id].height));
	const widths = ids.map((id, i) => (sizes[i].width + 2 * DEVICES[frames[id]].bezel) * (spec.screens[id].scale ?? 1));
	const gap = 0.45;
	const total = widths.reduce((a, b) => a + b, 0) + gap * (ids.length - 1);
	const mixed = new Set(Object.values(frames)).size > 1;
	let x = -total / 2;
	return Object.fromEntries(
		ids.map((id, i) => {
			const s = spec.screens[id];
			const cx = x + widths[i] / 2;
			x += widths[i] + gap;
			const z = frames[id] === "laptop" ? -1 : mixed && frames[id] === "phone" ? 0.6 : 0;
			const placement: Placement = {
				frame: frames[id],
				...sizes[i],
				position: (s.position as Vec3 | undefined) ?? [cx, 0, z],
				yaw: s.yaw ?? (ids.length > 1 ? Math.max(-28, Math.min(28, -cx * 9)) : 0),
				scale: s.scale ?? 1,
			};
			return [id, placement];
		}),
	);
}

/** How long the smoothed cursor keeps gliding and bouncing after its last movement or click. */
const CURSOR_SETTLE_MS = 1000;

/** When a recording's picture can change: new browser frames, cursor motion, annotations coming or going. */
export function changeIntervals(
	tl: Pick<Timeline, "frameTimes">,
	samples: CursorSample[],
	annotations: { startMs: number; endMs: number }[],
): [number, number][] | null {
	if (!tl.frameTimes?.length) return null;
	// One video frame is 33 ms: a little slack on both sides.
	const list: [number, number][] = tl.frameTimes.map((t) => [t - 50, t + 100]);
	samples.forEach((s, i) => {
		const p = samples[i - 1];
		const still =
			p &&
			p.cx === s.cx &&
			p.cy === s.cy &&
			p.cursorType === s.cursorType &&
			p.visible === s.visible &&
			s.interactionType === "move";
		if (!still) list.push([Math.min(p?.timeMs ?? s.timeMs, s.timeMs) - 50, s.timeMs + CURSOR_SETTLE_MS]);
	});
	for (const a of annotations) for (const t of [a.startMs, a.endMs]) list.push([t - 50, t + 100]);
	return mergeIntervals(list).map(([a, b]) => [Math.round(a), Math.round(b)]);
}

interface CloseView {
	startMs: number;
	endMs: number;
	/** When the last action in this view is finished. */
	doneMs: number;
	u: number;
	v: number;
	zoom: number;
	label: string;
}

/** The zooms demoreel derived for the flat video, as points on the screen (recording times). */
function closeViews(l: LoadedScreen): CloseView[] {
	const tl = l.timeline;
	if (!tl) return [];
	return tl.zoomRegions.flatMap((z) => {
		const inside = tl.actions.filter(
			(a) =>
				(a.zoomBox ?? a.box) &&
				a.zoom &&
				a.arriveMs <= z.endMs &&
				a.endMs >= z.startMs &&
				(z.source === "manual") === (a.kind === "zoom"),
		);
		if (!inside.length) return [];
		const boxes = inside.map((a) => (a.zoomBox ?? a.box) as Box);
		const x0 = Math.min(...boxes.map((b) => b.x));
		const x1 = Math.max(...boxes.map((b) => b.x + b.width));
		const y0 = Math.min(...boxes.map((b) => b.y));
		const y1 = Math.max(...boxes.map((b) => b.y + b.height));
		const label = inside.map((a) => a.label ?? a.text ?? a.kind).join(", ");
		return [
			{
				startMs: z.startMs,
				endMs: z.endMs,
				doneMs: Math.min(z.endMs, Math.max(...inside.map((a) => a.endMs))),
				u: (x0 + x1) / 2 / tl.viewport.width,
				v: (y0 + y1) / 2 / tl.viewport.height,
				zoom: DEPTH_SCALES[z.depth],
				label,
			},
		];
	});
}

// --- Loading ---------------------------------------------------------------------------------------

const IMAGE = /\.(png|jpe?g|webp)$/i;
const VIDEO = /\.(mp4|m4v|mov|webm|mkv)$/i;
const SCRIPT = /\.[cm]?[jt]s$/i;

async function probeSize(file: string): Promise<{ width: number; height: number }> {
	const out = await run(ffprobeBin(), [
		"-v",
		"error",
		"-select_streams",
		"v:0",
		"-show_entries",
		"stream=width,height",
		"-of",
		"csv=p=0:s=x",
		file,
	]);
	const m = /^(\d+)x(\d+)/.exec(out.trim());
	if (!m) throw new DemoreelError(`${file} has no readable video or image stream`);
	return { width: Number(m[1]), height: Number(m[2]) };
}

/** Loads a demoreel output directory, a video or an image. */
export async function loadScreen(source: string): Promise<LoadedScreen> {
	if (!fs.existsSync(source)) throw new DemoreelError(`stage source not found: ${source}`);
	if (fs.statSync(source).isDirectory()) {
		const timeline = readTimeline(source);
		const file = path.join(source, timeline.files?.recording ?? "recording.mp4");
		if (!fs.existsSync(file)) throw new DemoreelError(`recording not found: ${file}`, "re-run `demoreel run`");
		const cursor = `${file}.cursor.json`;
		const samples = fs.existsSync(cursor)
			? (JSON.parse(fs.readFileSync(cursor, "utf8")).samples as CursorSample[])
			: [];
		return {
			kind: "recording",
			file,
			...timeline.frameSize,
			durationMs: timeline.durationMs,
			dir: source,
			timeline,
			samples,
		};
	}
	if (IMAGE.test(source)) return { kind: "image", file: source, ...(await probeSize(source)), durationMs: 0 };
	if (VIDEO.test(source)) {
		const durationMs = Math.round((await probeDuration(source)) * 1000);
		return { kind: "video", file: source, ...(await probeSize(source)), durationMs };
	}
	throw new DemoreelError(
		`cannot show ${source} on a screen`,
		"use a scenario file, a demoreel output directory, a video or an image",
	);
}

export interface LoadedStage {
	spec: StageSpec;
	/** Directory the stage's `source` paths are relative to. */
	baseDir: string;
	/** Where it renders to unless told otherwise. */
	outDir: string;
	/** The file it was read from, if any. */
	file?: string;
}

/**
 * Reads a stage from a .json file, a TypeScript / JavaScript module (`export default
 * defineStage({...})`) or an output directory with a stage.json. A plain recording directory, a
 * video or an image becomes a stage with default settings.
 */
export async function loadStage(target: string): Promise<LoadedStage> {
	const abs = path.resolve(target);
	if (!fs.existsSync(abs)) throw new DemoreelError(`stage not found: ${abs}`);
	if (fs.statSync(abs).isDirectory()) {
		const file = path.join(abs, "stage.json");
		if (fs.existsSync(file)) return { ...(await loadStage(file)), outDir: abs };
		// Next to the flat video, which keeps its own MP4 and marks.
		const name = `${readTimeline(abs).scenario}-stage`;
		return { spec: { name, screens: { screen: { source: "." } } }, baseDir: abs, outDir: path.join(abs, "stage") };
	}
	const baseDir = path.dirname(abs);
	const stem = path.basename(abs).replace(/(\.stage)?\.\w+$/i, "");
	const named = (spec: StageSpec, fallback: string): LoadedStage => {
		const name = spec.name ?? fallback;
		return { spec: { ...spec, name }, baseDir, outDir: path.resolve("out", name), file: abs };
	};
	if (VIDEO.test(abs) || IMAGE.test(abs))
		return named({ screens: { screen: { source: path.basename(abs) } } }, `${stem}-stage`);
	if (SCRIPT.test(abs)) return named(parseStage(await loadModule(abs, (m) => m.default ?? m.stage), target), stem);
	try {
		return named(
			parseStage(JSON.parse(fs.readFileSync(abs, "utf8")), target),
			stem === "stage" ? path.basename(baseDir) : stem,
		);
	} catch (e) {
		if (e instanceof SyntaxError) throw new DemoreelError(`${target} is not valid JSON: ${e.message}`);
		throw e;
	}
}

export interface RenderStageOptions {
	/** `source` paths are relative to this directory (default: cwd). */
	baseDir?: string;
	/** Default: out/<name>. */
	outDir?: string;
	/** The file the stage was read from: never overwritten by the resolved stage.json. */
	file?: string;
	frameRate?: number;
	gpu?: GpuMode;
	/** Record scenario sources (default). `false` reuses recordings from an earlier run where they exist. */
	record?: boolean;
	/** Playwright storageState JSON for recording scenario sources. */
	storageState?: string;
	/** Replaces the stage's music. */
	music?: MusicInput;
	verbose?: boolean;
	log?: (msg: string) => void;
	onProgress?: (percent: number) => void;
}

export interface StageResult {
	name: string;
	outDir: string;
	outputPath: string;
	/** The stage with its sources pointing at the recordings: edit it and run `demoreel stage <outDir>`. */
	stagePath: string;
	marksPath: string;
	marks: Marks;
	width: number;
	height: number;
	bytes: number;
	durationMs: number;
	gpu: boolean;
	renderMs: number;
	setupMs: number;
	warnings: string[];
	audioMuxed: boolean;
	musicMuxed: boolean;
	vttPath?: string;
}

/** Records what needs recording, renders the stage and adds voice and music. */
export async function renderStage(input: StageSpec, opts: RenderStageOptions = {}): Promise<StageResult> {
	const t0 = Date.now();
	const spec = parseStage(input);
	const log = opts.log ?? ((m: string) => console.error(m));
	const baseDir = path.resolve(opts.baseDir ?? ".");
	const name = spec.name ?? "stage";
	const outDir = path.resolve(opts.outDir ?? path.join("out", name));
	fs.mkdirSync(outDir, { recursive: true });

	const loaded: Record<string, LoadedScreen> = {};
	const sources: Record<string, string> = {};
	for (const [id, s] of Object.entries(spec.screens)) {
		let source = path.resolve(baseDir, s.source);
		if (SCRIPT.test(source)) {
			const scenarioFile = source;
			source = path.join(outDir, "screens", id);
			if (opts.record === false && fs.existsSync(path.join(source, "timeline.json")))
				log(`  reusing the recording of "${id}"`);
			else {
				log(`recording "${id}" -> ${source}`);
				const scenario = await loadScenario(scenarioFile);
				await recordScenario(scenario, { outDir: source, scenarioFile, storageState: opts.storageState, log });
			}
		}
		loaded[id] = await loadScreen(source);
		sources[id] = source;
	}

	const planned = planStage(spec, loaded, opts.frameRate ?? 30);
	const { plan, marks, warnings } = planned;
	const portable = (p: string) => (path.relative(outDir, p) || ".").split(path.sep).join("/");
	const stagePath = path.join(outDir, "stage.json");
	const resolved = {
		...spec,
		$schema: STAGE_SCHEMA_URL,
		name,
		screens: Object.fromEntries(
			Object.entries(spec.screens).map(([id, s]) => [id, { ...s, source: portable(sources[id]) }]),
		),
		...(spec.music ? { music: portableMusic(spec.music as MusicInput, baseDir, portable) } : {}),
	};
	if (!opts.file || path.resolve(opts.file) !== stagePath)
		fs.writeFileSync(stagePath, `${JSON.stringify(resolved, null, 2)}\n`);
	const marksPath = path.join(outDir, "marks.json");
	fs.writeFileSync(marksPath, JSON.stringify(marks, null, 1));

	const outputPath = path.join(outDir, `${name}.mp4`);
	const ids = Object.keys(loaded);
	const media = new Map(ids.map((id) => [`/__demoreel/stage/${id}${path.extname(loaded[id].file)}`, loaded[id].file]));
	const rendered = await withRendererPage(
		{ ...opts, log, outputPath },
		[
			(req, res, url) => {
				const file = media.get(url.pathname);
				if (!file) return false;
				sendFile(req, res, file);
				return true;
			},
		],
		(page, software) =>
			page.evaluate(
				(req) =>
					(
						window as unknown as { demoreel: { renderStage(r: unknown): Promise<{ bytes: number; renderMs: number }> } }
					).demoreel.renderStage(req),
				{ plan, urls: Object.fromEntries([...media.keys()].map((u, i) => [ids[i], u])), software },
			),
	);

	let audio: Awaited<ReturnType<typeof muxAudioTracks>> = { audioMuxed: false, musicMuxed: false };
	const music = normalizeMusicConfig(opts.music ?? planned.music);
	const wantsMusic = music && music.enabled !== false && (music.src || (music.provider && music.prompt));
	if (planned.voiceCues.length || wantsMusic) {
		try {
			const musicPath = wantsMusic
				? (
						await resolveMusicTrack(music, {
							durationMs: planned.durationMs,
							baseDir: opts.music ? process.cwd() : baseDir,
							log,
						})
					).filePath
				: undefined;
			audio = await muxAudioTracks(outputPath, {
				voiceCues: planned.voiceCues,
				musicPath,
				music,
				outputDurationMs: planned.durationMs,
				baseDir: outDir,
			});
		} catch (e) {
			warnings.push(`audio mux skipped: ${(e as Error).message}`);
		}
	}
	for (const f of lintVoiceCues(planned.voiceCues, planned.durationMs))
		warnings.push(`[voice:${f.severity}] ${f.message}`);
	return {
		name,
		outDir,
		outputPath,
		stagePath,
		marksPath,
		marks,
		width: plan.width,
		height: plan.height,
		bytes: fs.statSync(outputPath).size,
		durationMs: planned.durationMs,
		gpu: rendered.gpu,
		renderMs: rendered.result.renderMs,
		setupMs: Date.now() - t0 - rendered.result.renderMs,
		warnings,
		...audio,
	};
}

function portableMusic(music: MusicInput, baseDir: string, portable: (p: string) => string): MusicInput {
	const local = (src: string) => (/^https?:\/\//i.test(src) ? src : portable(path.resolve(baseDir, src)));
	if (typeof music === "string") return local(music);
	return music.src ? { ...music, src: local(music.src) } : music;
}
