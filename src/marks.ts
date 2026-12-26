/**
 * framesheet marks (schema: github.com/phil65/framesheet/schema/marks.schema.json) for the
 * rendered video: clicks as points, action targets / highlights / zooms as regions, captions as
 * spans. Times are seconds of the *output* (after trim/speed regions); coordinates are
 * fractions of the output frame, i.e. mapped through the padding layout and the zoom camera,
 * so `framesheet inspect out.mp4 --marks marks.json` draws them where they appear.
 */
import { sourceToOutputMs } from "./idle.ts";
import {
	applyCamera,
	boxToStage,
	cameraAt,
	clipRect,
	clipUnit,
	DEPTH_SCALES,
	type NormRect,
	pointInCrop,
	type StageLayout,
	toStage,
	zoomProgress,
} from "./layout.ts";
import { arrowRectForTarget, captionRect, type LookOptions, pageArrowBox } from "./project.ts";
import type {
	ActionRecord,
	ArrowAnnotation,
	BlurAnnotation,
	Caption,
	ImageAnnotation,
	SpeedRegion,
	TrimRegion,
	Viewport,
	VoiceCue,
	ZoomRegion,
} from "./types.ts";
import { normalizeDepth } from "./zoom.ts";

export { applyCamera, cameraAt, zoomProgress };

export interface MarkPoint {
	t: number;
	x: number;
	y: number;
	label?: string | null;
	kind?: string | null;
	duration?: number;
}

export interface MarkRegion {
	start: number;
	end: number;
	x?: number | null;
	y?: number | null;
	w?: number | null;
	h?: number | null;
	label?: string | null;
	kind?: string | null;
}

export interface MarkSpan extends MarkRegion {
	label: string;
}

export interface Marks {
	frame?: { width: number; height: number } | null;
	points: MarkPoint[];
	regions: MarkRegion[];
	spans: MarkSpan[];
}

export interface MarksInput {
	viewport: Viewport;
	durationMs: number;
	actions: ActionRecord[];
	captions: Caption[];
	blurs?: BlurAnnotation[];
	arrows?: ArrowAnnotation[];
	images?: ImageAnnotation[];
	voiceCues?: VoiceCue[];
	zoomRegions: ZoomRegion[];
	trimRegions?: TrimRegion[];
	speedRegions?: SpeedRegion[];
	layout: StageLayout;
	look: Pick<LookOptions, "captionPosition" | "watermark">;
}

export interface TargetRect {
	action: ActionRecord;
	/** Recording ms. */
	startMs: number;
	endMs: number;
	/** Output-frame rect (clipped), sampled once the cursor has landed. */
	rect: NormRect;
}

/** Action target boxes in output-frame coordinates (padding + zoom camera applied). */
export function targetRects(input: Pick<MarksInput, "actions" | "viewport" | "layout" | "zoomRegions">): TargetRect[] {
	const out: TargetRect[] = [];
	for (const a of input.actions) {
		if (!a.box || a.kind === "zoom" || a.kind === "blur" || a.kind === "arrow" || a.kind === "image") continue;
		// Sample the camera once the cursor has landed (zoom is then (nearly) complete).
		const t = Math.min(a.endMs, a.arriveMs + 300);
		const cropped = clipRect(boxToStage(input.layout, input.viewport, a.box), input.layout.video);
		if (!cropped) continue;
		const rect = clipUnit(applyCamera(cropped, input.zoomRegions, t));
		if (rect) out.push({ action: a, startMs: a.kind === "highlight" ? a.startMs : a.arriveMs, endMs: a.endMs, rect });
	}
	return out;
}

const overlapArea = (a: NormRect, b: { x: number; y: number; w: number; h: number }) =>
	Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) *
	Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));

/**
 * Resolves `captionPosition: "auto"`: bottom, unless the caption would cover a target active
 * while it is shown (with 400 ms slack); then top, if that overlaps less.
 */
export function placeCaptions(
	captions: Caption[],
	targets: TargetRect[],
	wanted: LookOptions["captionPosition"] | ((c: Caption) => LookOptions["captionPosition"]),
): Caption[] {
	const placed = captions.map((c) => {
		const position = typeof wanted === "function" ? wanted(c) : wanted;
		if (position !== "auto") return { ...c, position };
		const active = targets.filter((t) => t.endMs >= c.startMs - 400 && t.startMs <= c.endMs + 400);
		const cost = (p: "top" | "bottom") => {
			const r = captionRect(p);
			const box = { x: r.x / 100, y: r.y / 100, w: r.width / 100, h: r.height / 100 };
			return active.reduce((n, t) => n + overlapArea(t.rect, box), 0);
		};
		const bottom = cost("bottom");
		return { ...c, position: (bottom > 0 && cost("top") < bottom ? "top" : "bottom") as "top" | "bottom" };
	});
	// Prevent same-slot captions from overlapping into illegible double-rendered text.
	const sorted = [...placed].sort((a, b) => a.startMs - b.startMs);
	for (let i = 0; i < sorted.length; i++) {
		const cur = sorted[i];
		for (let j = i + 1; j < sorted.length; j++) {
			const next = sorted[j];
			if (next.position !== cur.position) continue;
			if (next.startMs < cur.endMs) {
				cur.endMs = Math.max(cur.startMs, next.startMs - 40);
			}
			break;
		}
	}
	return sorted.filter((c) => c.endMs - c.startMs >= 80);
}

const r4 = (v: number) => Math.round(v * 10000) / 10000;
const r3 = (v: number) => Math.round(v * 1000) / 1000;

function describe(a: ActionRecord): string {
	const what = a.label ?? (a.text ? `"${a.text}"` : undefined);
	return what ? `${a.kind} ${what}` : a.kind;
}

export function buildMarks(input: MarksInput): Marks {
	const { viewport: vp, layout, zoomRegions: zr } = input;
	const out = (ms: number) => r3(Math.max(0, sourceToOutputMs(ms, input.trimRegions, input.speedRegions)) / 1000);
	const endS = out(input.durationMs);
	const box = (rect: NormRect | null) => (rect ? { x: r4(rect.x), y: r4(rect.y), w: r4(rect.w), h: r4(rect.h) } : null);
	const marks: Marks = { points: [], regions: [], spans: [] };

	for (const t of targetRects(input)) {
		const start = out(t.startMs);
		marks.regions.push({
			start,
			end: Math.min(endS, Math.max(start, out(t.endMs))),
			...(box(t.rect) as NormRect),
			label: describe(t.action),
			kind: t.action.kind === "highlight" ? "highlight" : "target",
		});
	}
	for (const a of input.actions) {
		if (a.point && (a.kind === "click" || a.kind === "select" || a.kind === "type")) {
			if (!pointInCrop(a.point, vp, layout.crop)) continue;
			const t = a.kind === "type" ? a.arriveMs : a.endMs;
			const p = applyCamera({ ...toStage(layout, vp, a.point), w: 0, h: 0 }, zr, t);
			if (p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1) {
				marks.points.push({
					t: Math.min(endS, out(t)),
					x: r4(p.x),
					y: r4(p.y),
					label: describe(a),
					kind: a.kind,
					...(a.kind === "type" ? { duration: r3(Math.max(0, out(a.endMs) - out(a.arriveMs))) } : {}),
				});
			}
		}
	}

	for (const z of zr) {
		const start = out(z.startMs);
		marks.regions.push({
			start,
			end: Math.max(start, Math.min(endS, out(z.endMs))),
			label: `zoom ${DEPTH_SCALES[normalizeDepth(z.depth)]}x (${z.source ?? "auto"})`,
			kind: "zoom",
		});
	}
	for (const s of input.speedRegions ?? []) {
		marks.regions.push({ start: out(s.startMs), end: out(s.endMs), label: `${s.speed}x`, kind: "speed" });
	}
	for (const v of input.voiceCues ?? []) {
		const start = out(v.startMs);
		marks.regions.push({
			start,
			end: Math.max(start, Math.min(endS, out(v.endMs))),
			label: `${v.id}: ${v.text}`,
			kind: "voice",
		});
	}

	for (const b of input.blurs ?? []) {
		const bEndMs = b.endMs === "end" ? input.durationMs : b.endMs;
		const start = out(b.startMs);
		const sampleT = Math.min(bEndMs, b.startMs + Math.min(350, (bEndMs - b.startMs) / 2));
		let rect: NormRect | null = null;
		if (b.rect) {
			rect = clipUnit({ x: b.rect.x / 100, y: b.rect.y / 100, w: b.rect.width / 100, h: b.rect.height / 100 });
		} else if (b.box) {
			const pad = b.padding ?? 4;
			const padded = {
				x: Math.max(0, b.box.x - pad),
				y: Math.max(0, b.box.y - pad),
				width: b.box.width + pad * 2,
				height: b.box.height + pad * 2,
			};
			const cropped = clipRect(boxToStage(layout, vp, padded), layout.video);
			if (!cropped) continue;
			rect = clipUnit(applyCamera(cropped, zr, sampleT));
		}
		marks.regions.push({
			start,
			end: Math.max(start, Math.min(endS, out(bEndMs))),
			...(box(rect) ?? {}),
			label: b.label ?? "blur",
			kind: "blur",
		});
	}

	for (const a of input.arrows ?? []) {
		const start = out(a.startMs);
		const sizePct = Math.min(40, Math.max(3, a.size ?? 9));
		let rect: NormRect | null = null;
		if (a.rect) {
			rect = clipUnit({ x: a.rect.x / 100, y: a.rect.y / 100, w: a.rect.width / 100, h: a.rect.height / 100 });
		} else if (a.box) {
			// Mode "dom": drawn in the page, see the arrow in scene.ts.
			const box = a.mode === "dom" ? pageArrowBox(a.box, a.direction, sizePct, vp) : a.box;
			const cropped = clipRect(boxToStage(layout, vp, box), layout.video);
			if (!cropped) continue;
			const sampleT = Math.min(a.endMs, a.startMs + Math.min(350, (a.endMs - a.startMs) / 2));
			const stage = applyCamera(cropped, zr, sampleT);
			if (a.mode === "dom") {
				rect = clipUnit(stage);
			} else {
				const r = arrowRectForTarget(stage, a.direction, sizePct);
				rect = clipUnit({ x: r.x / 100, y: r.y / 100, w: r.width / 100, h: r.height / 100 });
			}
		}
		marks.regions.push({
			start,
			end: Math.max(start, Math.min(endS, out(a.endMs))),
			...(box(rect) ?? {}),
			label: a.label ?? `arrow ${a.direction}`,
			kind: "arrow",
		});
	}

	const imageList: ImageAnnotation[] = [...(input.images ?? [])];
	if (input.look.watermark) {
		const wm = input.look.watermark;
		const w = wm.width ?? 10;
		const h = wm.height ?? 8;
		const pos = wm.position ?? "bottom-right";
		const x = typeof pos === "object" ? pos.x : pos.endsWith("left") ? 2.5 : 97.5 - w;
		const y = typeof pos === "object" ? pos.y : pos.startsWith("top") ? 2.5 : 97.5 - h;
		imageList.push({ startMs: 0, endMs: "end", src: wm.src, x, y, width: w, height: h, label: "watermark" });
	}
	for (const img of imageList) {
		const imgEndMs = img.endMs === "end" ? input.durationMs : img.endMs;
		const start = out(img.startMs);
		const rect = clipUnit({ x: img.x / 100, y: img.y / 100, w: img.width / 100, h: img.height / 100 });
		marks.regions.push({
			start,
			end: Math.max(start, Math.min(endS, out(imgEndMs))),
			...(box(rect) ?? {}),
			label: img.label ?? "image",
			kind: "image",
		});
	}

	for (const cap of input.captions) {
		const c = captionRect(cap.position ?? input.look.captionPosition);
		const start = out(cap.startMs);
		marks.spans.push({
			start,
			end: Math.max(start, Math.min(endS, out(cap.endMs))),
			label: cap.text,
			kind: "caption",
			x: c.x / 100,
			y: c.y / 100,
			w: c.width / 100,
			h: c.height / 100,
		});
	}
	marks.points.sort((a, b) => a.t - b.t);
	marks.regions.sort((a, b) => a.start - b.start);
	marks.spans.sort((a, b) => a.start - b.start);
	return marks;
}
