/**
 * Geometry of OpenScreen's composite: where the recording sits on the output canvas ("stage")
 * and how a zoom region transforms it. Mirrors frameRenderer.ts::updateLayout (padding + crop),
 * compositeLayout.ts::centerRect, focusUtils.ts::clampFocusToScale and
 * zoomTransform.ts::computeZoomTransform for the no-webcam case demoreel writes.
 */
import type { Box, CropRegion, Depth, Viewport, ZoomRegion } from "./types.ts";

/** OpenScreen ZOOM_DEPTH_SCALES (src/components/video-editor/types.ts). */
export const DEPTH_SCALES: Record<Depth, number> = { 1: 1.25, 2: 1.5, 3: 1.8, 4: 2.2, 5: 3.5, 6: 5.0 };

export const DEFAULT_CROP: CropRegion = { x: 0, y: 0, width: 1, height: 1 };

/** Clamps a normalised crop region to OpenScreen's valid limits. */
export function normalizeCrop(crop?: CropRegion): CropRegion {
	if (!crop) return { ...DEFAULT_CROP };
	const x = Math.min(0.95, Math.max(0, crop.x));
	const y = Math.min(0.95, Math.max(0, crop.y));
	const width = Math.min(1 - x, Math.max(0.05, crop.width));
	const height = Math.min(1 - y, Math.max(0.05, crop.height));
	return { x, y, width, height };
}

/** A rectangle in stage-normalised coordinates (0-1 of the output canvas). */
export interface NormRect {
	x: number;
	y: number;
	w: number;
	h: number;
}

export interface StageLayout {
	/** Output canvas aspect ratio (width / height). */
	aspect: number;
	/** The (cropped) recording's rectangle on the stage, normalised. */
	video: NormRect;
	/** Normalised crop region applied to the recording (defaults to full frame). */
	crop?: CropRegion;
}

export function aspectValue(aspectRatio: string, video: Viewport): number {
	if (aspectRatio === "native") return video.width / video.height;
	const m = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(aspectRatio);
	if (!m) return 16 / 9;
	return Number(m[1]) / Number(m[2]);
}

/** Where the (optionally cropped) recording lands on the output canvas, for a padding of 0-100. */
export function stageLayout(
	video: Viewport,
	opts: { padding: number; aspectRatio: string; crop?: CropRegion },
): StageLayout {
	const crop = normalizeCrop(opts.crop);
	const effVideo: Viewport = { width: video.width * crop.width, height: video.height * crop.height };
	const aspect = aspectValue(opts.aspectRatio, effVideo);
	const paddingScale = 1 - (Math.min(100, Math.max(0, opts.padding)) / 100) * 0.4;
	// Work on a canvas of height 1 and width `aspect`.
	const maxW = aspect * paddingScale;
	const maxH = paddingScale;
	const scale = Math.min(maxW / effVideo.width, maxH / effVideo.height);
	const w = (effVideo.width * scale) / aspect;
	const h = effVideo.height * scale;
	return { aspect, video: { x: (1 - w) / 2, y: (1 - h) / 2, w, h }, crop };
}

/** Viewport px -> stage-normalised point (accounting for `layout.crop`). */
export function toStage(layout: StageLayout, vp: Viewport, p: { x: number; y: number }) {
	const crop = layout.crop ?? DEFAULT_CROP;
	const nx = (p.x / vp.width - crop.x) / crop.width;
	const ny = (p.y / vp.height - crop.y) / crop.height;
	return {
		x: layout.video.x + nx * layout.video.w,
		y: layout.video.y + ny * layout.video.h,
	};
}

export function boxToStage(layout: StageLayout, vp: Viewport, b: Box): NormRect {
	const crop = layout.crop ?? DEFAULT_CROP;
	const a = toStage(layout, vp, b);
	return {
		x: a.x,
		y: a.y,
		w: (b.width / (vp.width * crop.width)) * layout.video.w,
		h: (b.height / (vp.height * crop.height)) * layout.video.h,
	};
}

/** Clips a viewport pixel box to the active crop region; null if completely outside. */
export function clipBoxToCrop(box: Box, vp: Viewport, crop?: CropRegion): Box | null {
	const c = crop ?? DEFAULT_CROP;
	const x0 = Math.max(box.x, c.x * vp.width);
	const y0 = Math.max(box.y, c.y * vp.height);
	const x1 = Math.min(box.x + box.width, (c.x + c.width) * vp.width);
	const y1 = Math.min(box.y + box.height, (c.y + c.height) * vp.height);
	if (x1 - x0 <= 1e-4 || y1 - y0 <= 1e-4) return null;
	return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

/** Whether a viewport pixel point falls inside the active crop region. */
export function pointInCrop(p: { x: number; y: number }, vp: Viewport, crop?: CropRegion): boolean {
	const c = crop ?? DEFAULT_CROP;
	const eps = 1e-6;
	const nx = p.x / vp.width;
	const ny = p.y / vp.height;
	return nx >= c.x - eps && nx <= c.x + c.width + eps && ny >= c.y - eps && ny <= c.y + c.height + eps;
}

/** OpenScreen clamps the focus so a zoomed view never leaves the stage. */
export function clampFocus(focus: { cx: number; cy: number }, scale: number) {
	const m = Math.min(0.5, 1 / (2 * scale));
	const c = (v: number) => Math.min(1 - m, Math.max(m, Math.min(1, Math.max(0, v))));
	return { cx: c(focus.cx), cy: c(focus.cy) };
}

/** Applies a fully zoomed-in region (scale about the clamped focus) to a stage rect. */
export function zoomRect(r: NormRect, depth: Depth, focus: { cx: number; cy: number }): NormRect {
	const s = DEPTH_SCALES[depth];
	const f = clampFocus(focus, s);
	return { x: 0.5 + (r.x - f.cx) * s, y: 0.5 + (r.y - f.cy) * s, w: r.w * s, h: r.h * s };
}

/** Clips `r` to `bounds`; null if nothing is left. */
export function clipRect(r: NormRect, bounds: NormRect): NormRect | null {
	const x0 = Math.max(bounds.x, r.x);
	const y0 = Math.max(bounds.y, r.y);
	const x1 = Math.min(bounds.x + bounds.w, r.x + r.w);
	const y1 = Math.min(bounds.y + bounds.h, r.y + r.h);
	if (x1 - x0 <= 1e-4 || y1 - y0 <= 1e-4) return null;
	return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** Clips a rect to the unit square; null if nothing is left. */
export function clipUnit(r: NormRect): NormRect | null {
	return clipRect(r, { x: 0, y: 0, w: 1, h: 1 });
}

const ZOOM_IN_BEFORE_MS = 1022;
const ZOOM_IN_AFTER_MS = 500;
const ZOOM_OUT_MS = 1016;
const smooth = (x: number) => {
	const t = Math.min(1, Math.max(0, x));
	return t * t * (3 - 2 * t);
};

/** Approximate zoom progress (0-1) of a region at recording time t. */
export function zoomProgress(r: ZoomRegion, t: number): number {
	const inStart = r.startMs - ZOOM_IN_BEFORE_MS;
	if (t <= inStart || t >= r.endMs + ZOOM_OUT_MS) return 0;
	if (t < r.startMs + ZOOM_IN_AFTER_MS) return smooth((t - inStart) / (ZOOM_IN_BEFORE_MS + ZOOM_IN_AFTER_MS));
	if (t <= r.endMs) return 1;
	return 1 - smooth((t - r.endMs) / ZOOM_OUT_MS);
}

/** The camera at time t: the dominant zoom region and its progress. */
export function cameraAt(regions: ZoomRegion[], t: number) {
	let best: { region: ZoomRegion; p: number } | null = null;
	for (const r of regions) {
		const p = zoomProgress(r, t);
		if (p > 0 && (!best || p > best.p)) best = { region: r, p };
	}
	return best;
}

/** Stage rect -> output-frame rect under the camera at time t (OpenScreen computeZoomTransform). */
export function applyCamera(rect: NormRect, regions: ZoomRegion[], t: number): NormRect {
	const cam = cameraAt(regions, t);
	if (!cam) return rect;
	const depth = Math.min(6, Math.max(1, Math.round(cam.region.depth))) as Depth;
	const s = DEPTH_SCALES[depth];
	const f = clampFocus(cam.region.focus, s);
	const scale = 1 + (s - 1) * cam.p;
	const ox = (0.5 - f.cx * s) * cam.p;
	const oy = (0.5 - f.cy * s) * cam.p;
	return { x: rect.x * scale + ox, y: rect.y * scale + oy, w: rect.w * scale, h: rect.h * scale };
}
