/**
 * Writes an OpenScreen v2 project (`*.openscreen`) plus the cursor sidecar
 * (`<video>.cursor.json`, the file OpenScreen's main process reads in
 * electron/ipc/handlers.ts::readCursorRecordingFile).
 */
import fs from "node:fs";
import path from "node:path";
import { applyCamera, boxToStage, clipRect, normalizeCrop, stageLayout, type StageLayout } from "./layout.ts";
import type {
	ActionRecord,
	ArrowAnnotation,
	ArrowDirection,
	Box,
	BlurAnnotation,
	Caption,
	CaptionAnimation,
	CropRegion,
	CursorSample,
	ImageAnnotation,
	SpeedRegion,
	TrimRegion,
	Viewport,
	ZoomRegion,
} from "./types.ts";

export const PROJECT_VERSION = 2;
export const CURSOR_TELEMETRY_VERSION = 2;

export type KeyHudPosition = "bottom-right" | "top-right" | "bottom-left" | "top-left";
export type WatermarkPosition = "bottom-right" | "top-right" | "bottom-left" | "top-left" | { x: number; y: number };

export interface WatermarkOptions {
	/** Local image path (PNG/JPG/SVG/WebP, resolved relative to the scenario file) or `data:image/...` URL. */
	src: string;
	/** Corner preset or stage-percent coordinates (default `"bottom-right"`). */
	position?: WatermarkPosition;
	/** Width in percent of canvas width (default `10`). */
	width?: number;
	/** Height in percent of canvas height (default `8`). */
	height?: number;
}

export interface KeyHudOptions {
	/** Corner where shortcut keycap badges appear (default "bottom-right"). */
	position?: KeyHudPosition;
	/** How long each keycap stays visible (ms, default 1100). */
	durationMs?: number;
	/** Font size in px (default 24). */
	fontSize?: number;
}

export interface LookOptions {
	/** Wallpaper: "#hex", CSS gradient, or one of the bundled OpenScreen wallpapers ("/wallpapers/wallpaper1.jpg", "/wallpapers/wallpaper5.jpg", "/wallpapers/wallpaper12.jpg"). */
	wallpaper: string;
	/** 0-100; 40 => the recording covers 84% of the canvas. */
	padding: number;
	borderRadius: number;
	shadowIntensity: number;
	/** Blur the wallpaper backdrop behind the rounded video frame (default `false`). */
	showBlur?: boolean;
	motionBlurAmount: number;
	/** Normalized crop region (`0..1`) applied to the recorded frame (default full frame `{ x: 0, y: 0, width: 1, height: 1 }`). */
	crop?: CropRegion;
	/** "16:9", "9:16", "1:1", "4:3", "4:5", "16:10", "10:16" or "native". */
	aspectRatio: string;
	/** Where captions sit; "auto" (default) = bottom, unless that covers an active target. */
	captionPosition: "auto" | "bottom" | "top";
	captionFontSize: number;
	/** Entrance/exit text animation for captions (`"none" | "fade" | "rise" | "pop" | "slide-left" | "typewriter" | "pulse"`). */
	captionAnimation?: CaptionAnimation;
	/** Show floating keycap pills for `scene.press()` shortcuts (default false). */
	showKeys?: boolean | KeyHudOptions;
	/** Persistent image/logo watermark rendered across the whole video. */
	watermark?: WatermarkOptions;
}

export const DEFAULT_LOOK: LookOptions = {
	wallpaper: "linear-gradient(135deg, #1f2a6b 0%, #5b3fa8 55%, #c0589b 100%)",
	padding: 40,
	borderRadius: 14,
	shadowIntensity: 0.6,
	showBlur: false,
	motionBlurAmount: 0.2,
	aspectRatio: "16:9",
	captionPosition: "auto",
	captionFontSize: 30,
	captionAnimation: "none",
	showKeys: false,
};

/** Caption box in percent of the output canvas (OpenScreen annotation position/size). */
export function captionRect(position: LookOptions["captionPosition"] | undefined) {
	return { x: 15, y: position === "top" ? 3.5 : 88.5, width: 70, height: 8 };
}

const KEY_LABELS: Record<string, string> = {
	meta: "⌘",
	cmd: "⌘",
	command: "⌘",
	control: "Ctrl",
	ctrl: "Ctrl",
	controlormeta: "⌘",
	shift: "⇧",
	alt: "Alt",
	option: "⌥",
	enter: "↵",
	return: "↵",
	escape: "Esc",
	esc: "Esc",
	backspace: "⌫",
	delete: "Del",
	tab: "⇥",
	space: "Space",
	" ": "Space",
	arrowup: "↑",
	arrowdown: "↓",
	arrowleft: "←",
	arrowright: "→",
};

/** Formats a Playwright key chord (e.g. "Control+Shift+K") into a compact keycap label ("Ctrl + ⇧ + K"). */
export function formatKeycap(key: string): string {
	return key
		.split("+")
		.map((part) => {
			const trimmed = part.trim();
			const mapped = KEY_LABELS[trimmed.toLowerCase()];
			if (mapped) return mapped;
			return trimmed.length === 1 ? trimmed.toUpperCase() : trimmed;
		})
		.filter(Boolean)
		.join(" + ");
}

/** Keycap HUD box in percent of the output canvas (sits clear of top/bottom captions). */
export function keycapRect(position: KeyHudPosition = "bottom-right", text = "") {
	const width = Math.min(34, Math.max(12, 8 + text.length * 1.5));
	const height = 6.5;
	const x = position.endsWith("left") ? 4 : 95 - width;
	const y = position.startsWith("top") ? 13 : 77.5;
	return { x: Math.round(x * 10) / 10, y, width: Math.round(width * 10) / 10, height };
}

/** Builds OpenScreen text annotations for `scene.press()` actions when enabled globally or per-action. */
export function keycapAnnotations(actions: ActionRecord[], look: LookOptions = DEFAULT_LOOK, startZIndex = 1) {
	const globalOn = Boolean(look.showKeys);
	const opts: KeyHudOptions = typeof look.showKeys === "object" && look.showKeys ? look.showKeys : {};
	const position = opts.position ?? "bottom-right";
	const defaultDur = opts.durationMs ?? 1100;
	const fontSize = opts.fontSize ?? 24;

	const presses = actions.filter((a) => a.kind === "press" && (a.showKey ?? globalOn) && (a.text ?? a.label));
	return presses.map((a, i) => {
		const raw = a.text ?? a.label ?? "";
		const text = formatKeycap(raw);
		const r = keycapRect(position, text);
		const nextStart = presses[i + 1]?.startMs;
		const desiredEnd = a.startMs + (a.keyDurationMs ?? defaultDur);
		const endMs =
			nextStart !== undefined ? Math.max(a.startMs + 250, Math.min(desiredEnd, nextStart - 60)) : desiredEnd;
		return {
			id: `keycap-${i + 1}`,
			startMs: Math.round(a.startMs),
			endMs: Math.round(endMs),
			type: "text",
			content: text,
			textContent: text,
			position: { x: r.x, y: r.y },
			size: { width: r.width, height: r.height },
			style: {
				color: "#f8fafc",
				backgroundColor: "rgba(15, 18, 32, 0.88)",
				fontSize,
				fontFamily: "'JetBrains Mono', ui-monospace, 'DejaVu Sans Mono', monospace",
				fontWeight: "bold",
				fontStyle: "normal",
				textDecoration: "none",
				textAlign: "center",
				textAnimation: "none",
			},
			zIndex: startZIndex + i,
		};
	});
}

export function captionAnnotations(captions: Caption[], look: LookOptions = DEFAULT_LOOK, startZIndex = 1) {
	return captions.map((c, i) => {
		const r = captionRect(c.position ?? look.captionPosition);
		return {
			id: `annotation-${i + 1}`,
			startMs: Math.round(c.startMs),
			endMs: Math.round(c.endMs),
			type: "text" as const,
			content: c.text,
			textContent: c.text,
			position: { x: r.x, y: r.y },
			size: { width: r.width, height: r.height },
			style: {
				color: "#ffffff",
				backgroundColor: "rgba(12, 14, 28, 0.72)",
				fontSize: look.captionFontSize,
				fontFamily: "Inter, 'DejaVu Sans', system-ui, sans-serif",
				fontWeight: "bold",
				fontStyle: "normal",
				textDecoration: "none",
				textAlign: "center",
				textAnimation: c.animation ?? look.captionAnimation ?? "none",
			},
			zIndex: startZIndex + i,
		};
	});
}

const DEFAULT_BASE_STYLE = {
	color: "#ffffff",
	backgroundColor: "transparent",
	fontSize: 32,
	fontFamily: "Inter",
	fontWeight: "bold",
	fontStyle: "normal",
	textDecoration: "none",
	textAlign: "left",
	textAnimation: "none",
};

const MIME_BY_EXT: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".svg": "image/svg+xml",
	".gif": "image/gif",
};

/** Resolves a `data:image/...` URL or reads a local image file and encodes it as a data URL. */
export function resolveImageDataUrl(src: string, baseDir?: string): string {
	if (src.startsWith("data:image/")) return src;
	const resolved = path.isAbsolute(src) ? src : path.resolve(baseDir ?? process.cwd(), src);
	if (!fs.existsSync(resolved)) {
		throw new Error(`image annotation not found: ${resolved}`);
	}
	const ext = path.extname(resolved).toLowerCase();
	const mime = MIME_BY_EXT[ext] ?? "image/png";
	const b64 = fs.readFileSync(resolved).toString("base64");
	return `data:${mime};base64,${b64}`;
}

function clampPct(v: number, min = 0, max = 100) {
	return Math.round(Math.min(max, Math.max(min, v)) * 100) / 100;
}

const DEFAULT_BLUR_FREEHAND_POINTS = [
	{ x: 10, y: 30 },
	{ x: 25, y: 10 },
	{ x: 55, y: 8 },
	{ x: 82, y: 20 },
	{ x: 90, y: 45 },
	{ x: 78, y: 72 },
	{ x: 52, y: 90 },
	{ x: 22, y: 84 },
	{ x: 8, y: 58 },
];

/** Converts recorded `BlurAnnotation`s into OpenScreen `type: "blur"` regions (skipping DOM-blurred elements). */
export function blurAnnotations(
	blurs: BlurAnnotation[],
	opts: {
		viewport: Viewport;
		layout: StageLayout;
		durationMs: number;
		zoomRegions?: ZoomRegion[];
		startZIndex?: number;
	},
) {
	const z0 = opts.startZIndex ?? 1;
	const overlayBlurs = blurs.filter((b) => b.mode !== "dom");
	const out: Array<{
		id: string;
		startMs: number;
		endMs: number;
		type: "blur";
		content: string;
		position: { x: number; y: number };
		size: { width: number; height: number };
		style: typeof DEFAULT_BASE_STYLE;
		zIndex: number;
		blurData: {
			type: "blur" | "mosaic";
			shape: "rectangle" | "oval";
			color: "black" | "white";
			intensity: number;
			blockSize: number;
			freehandPoints: Array<{ x: number; y: number }>;
		};
	}> = [];
	for (const b of overlayBlurs) {
		const endMs = b.endMs === "end" ? Math.max(b.startMs + 100, opts.durationMs) : b.endMs;
		let x: number;
		let y: number;
		let width: number;
		let height: number;
		if (b.rect) {
			({ x, y, width, height } = b.rect);
		} else if (b.box) {
			const pad = b.padding ?? 4;
			const padded = {
				x: Math.max(0, b.box.x - pad),
				y: Math.max(0, b.box.y - pad),
				width: b.box.width + pad * 2,
				height: b.box.height + pad * 2,
			};
			const rawStage = clipRect(boxToStage(opts.layout, opts.viewport, padded), opts.layout.video);
			if (!rawStage) continue;
			const sampleT = Math.min(endMs, b.startMs + Math.min(350, (endMs - b.startMs) / 2));
			const stage = opts.zoomRegions?.length ? applyCamera(rawStage, opts.zoomRegions, sampleT) : rawStage;
			x = stage.x * 100;
			y = stage.y * 100;
			width = stage.w * 100;
			height = stage.h * 100;
		} else {
			x = 25;
			y = 25;
			width = 20;
			height = 10;
		}
		const idx = out.length;
		out.push({
			id: `blur-${idx + 1}`,
			startMs: Math.round(b.startMs),
			endMs: Math.round(endMs),
			type: "blur" as const,
			content: "",
			position: { x: clampPct(x), y: clampPct(y) },
			size: { width: clampPct(width, 1, 100), height: clampPct(height, 1, 100) },
			style: { ...DEFAULT_BASE_STYLE },
			zIndex: z0 + idx,
			blurData: {
				type: b.type ?? "blur",
				shape: b.shape ?? "rectangle",
				color: b.color ?? "black",
				intensity: Math.min(40, Math.max(2, b.intensity ?? 14)),
				blockSize: Math.min(48, Math.max(4, b.blockSize ?? 12)),
				freehandPoints: DEFAULT_BLUR_FREEHAND_POINTS.map((p) => ({ ...p })),
			},
		});
	}
	return out;
}

/** Where the arrow of scene.ts is drawn in the page, in viewport px (without `cssZoom`). */
export function pageArrowBox(box: Box, dir: ArrowDirection, sizePct: number, vp: Viewport): Box {
	const size = Math.max(28, Math.min(vp.width, vp.height) * (sizePct / 100));
	const gap = dir.includes("-") ? 4 : 8;
	const x = /right$/.test(dir)
		? box.x - size - gap
		: /left$/.test(dir)
			? box.x + box.width + gap
			: box.x + (box.width - size) / 2;
	const y = /^down/.test(dir)
		? box.y - size - gap
		: /^up/.test(dir)
			? box.y + box.height + gap
			: box.y + (box.height - size) / 2;
	return {
		x: Math.max(0, Math.min(vp.width - size, x)),
		y: Math.max(0, Math.min(vp.height - size, y)),
		width: size,
		height: size,
	};
}

/** Places a directional arrow box just outside a target rect pointing toward it. */
export function arrowRectForTarget(
	stage: { x: number; y: number; w: number; h: number },
	dir: ArrowDirection,
	sizePct: number,
) {
	const tx = stage.x * 100;
	const ty = stage.y * 100;
	const tw = stage.w * 100;
	const th = stage.h * 100;
	const cx = tx + tw / 2;
	const cy = ty + th / 2;
	const gap = 1.2;
	const w = sizePct;
	const h = sizePct;
	let x = cx - w / 2;
	let y = cy - h / 2;
	if (dir === "down") y = ty - h - gap;
	else if (dir === "up") y = ty + th + gap;
	else if (dir === "right") x = tx - w - gap;
	else if (dir === "left") x = tx + tw + gap;
	else if (dir === "down-right") {
		x = tx - w - gap * 0.5;
		y = ty - h - gap * 0.5;
	} else if (dir === "down-left") {
		x = tx + tw + gap * 0.5;
		y = ty - h - gap * 0.5;
	} else if (dir === "up-right") {
		x = tx - w - gap * 0.5;
		y = ty + th + gap * 0.5;
	} else if (dir === "up-left") {
		x = tx + tw + gap * 0.5;
		y = ty + th + gap * 0.5;
	}
	return { x: clampPct(x, 0, 100 - w), y: clampPct(y, 0, 100 - h), width: w, height: h };
}

/** Converts recorded `ArrowAnnotation`s into OpenScreen `type: "figure"` arrow regions (camera-projected). */
export function arrowAnnotations(
	arrows: ArrowAnnotation[],
	opts: { viewport: Viewport; layout: StageLayout; zoomRegions?: ZoomRegion[]; startZIndex?: number },
) {
	const z0 = opts.startZIndex ?? 1;
	const out: Array<{
		id: string;
		startMs: number;
		endMs: number;
		type: "figure";
		content: string;
		position: { x: number; y: number };
		size: { width: number; height: number };
		style: typeof DEFAULT_BASE_STYLE;
		zIndex: number;
		figureData: { arrowDirection: ArrowDirection; color: string; strokeWidth: number };
	}> = [];
	for (const a of arrows) {
		if (a.mode === "dom") continue;
		const sizePct = Math.min(40, Math.max(3, a.size ?? 9));
		let rect: { x: number; y: number; width: number; height: number };
		if (a.rect) {
			rect = a.rect;
		} else if (a.box) {
			const rawStage = clipRect(boxToStage(opts.layout, opts.viewport, a.box), opts.layout.video);
			if (!rawStage) continue;
			const sampleT = Math.min(a.endMs, a.startMs + Math.min(350, (a.endMs - a.startMs) / 2));
			const stage = opts.zoomRegions?.length ? applyCamera(rawStage, opts.zoomRegions, sampleT) : rawStage;
			rect = arrowRectForTarget(stage, a.direction, sizePct);
		} else {
			rect = { x: 45, y: 45, width: sizePct, height: sizePct };
		}
		const idx = out.length;
		out.push({
			id: `arrow-${idx + 1}`,
			startMs: Math.round(a.startMs),
			endMs: Math.round(a.endMs),
			type: "figure" as const,
			content: "",
			position: { x: clampPct(rect.x), y: clampPct(rect.y) },
			size: { width: clampPct(rect.width, 1, 100), height: clampPct(rect.height, 1, 100) },
			style: { ...DEFAULT_BASE_STYLE },
			zIndex: z0 + idx,
			figureData: {
				arrowDirection: a.direction,
				color: a.color ?? "#ffcc00",
				strokeWidth: a.strokeWidth ?? 4,
			},
		});
	}
	return out;
}

/** Converts recorded `ImageAnnotation`s (and optional `look.watermark`) into OpenScreen `type: "image"` regions. */
export function imageAnnotations(
	images: ImageAnnotation[],
	opts: { durationMs: number; baseDir?: string; watermark?: WatermarkOptions; startZIndex?: number },
) {
	const z0 = opts.startZIndex ?? 1;
	const list: ImageAnnotation[] = [...images];
	if (opts.watermark) {
		const wm = opts.watermark;
		const w = wm.width ?? 10;
		const h = wm.height ?? 8;
		const pos = wm.position ?? "bottom-right";
		let x: number;
		let y: number;
		if (typeof pos === "object") {
			x = pos.x;
			y = pos.y;
		} else {
			x = pos.endsWith("left") ? 2.5 : 97.5 - w;
			y = pos.startsWith("top") ? 2.5 : 97.5 - h;
		}
		list.push({
			startMs: 0,
			endMs: "end",
			src: wm.src,
			x,
			y,
			width: w,
			height: h,
			label: "watermark",
		});
	}
	return list.map((img, i) => {
		const dataUrl = resolveImageDataUrl(img.src, opts.baseDir);
		const endMs = img.endMs === "end" ? Math.max(img.startMs + 100, opts.durationMs) : img.endMs;
		return {
			id: img.label === "watermark" ? "watermark" : `image-${i + 1}`,
			startMs: Math.round(img.startMs),
			endMs: Math.round(endMs),
			type: "image" as const,
			content: dataUrl,
			imageContent: dataUrl,
			position: { x: clampPct(img.x), y: clampPct(img.y) },
			size: { width: clampPct(img.width, 1, 100), height: clampPct(img.height, 1, 100) },
			style: { ...DEFAULT_BASE_STYLE },
			zIndex: z0 + i,
		};
	});
}

export interface BuildProjectOptions {
	videoPath: string;
	zoomRegions: ZoomRegion[];
	captions: Caption[];
	blurs?: BlurAnnotation[];
	arrows?: ArrowAnnotation[];
	images?: ImageAnnotation[];
	actions?: ActionRecord[];
	trimRegions?: TrimRegion[];
	speedRegions?: SpeedRegion[];
	look?: Partial<LookOptions>;
	viewport?: Viewport;
	durationMs?: number;
	baseDir?: string;
}

export type OpenScreenProject = ReturnType<typeof buildProject>;

export function buildProject(opts: BuildProjectOptions) {
	const look = { ...DEFAULT_LOOK, ...opts.look };
	const videoPath = path.resolve(opts.videoPath);
	const viewport = opts.viewport ?? { width: 1920, height: 1080 };
	const layout = stageLayout(viewport, look);
	const durationMs =
		opts.durationMs ??
		Math.max(1000, ...opts.captions.map((c) => c.endMs), ...(opts.actions ?? []).map((a) => a.endMs));

	let z = 1;
	const blurs = blurAnnotations(opts.blurs ?? [], {
		viewport,
		layout,
		durationMs,
		zoomRegions: opts.zoomRegions,
		startZIndex: z,
	});
	z += blurs.length;
	const images = imageAnnotations(opts.images ?? [], {
		durationMs,
		baseDir: opts.baseDir,
		watermark: look.watermark,
		startZIndex: z,
	});
	z += images.length;
	const arrows = arrowAnnotations(opts.arrows ?? [], {
		viewport,
		layout,
		zoomRegions: opts.zoomRegions,
		startZIndex: z,
	});
	z += arrows.length;
	const captions = captionAnnotations(opts.captions, look, z);
	z += captions.length;
	const keycaps = keycapAnnotations(opts.actions ?? [], look, z);

	return {
		version: PROJECT_VERSION,
		// Legacy field: OpenScreen <= 1.2 (v1 projects) only reads `videoPath`; >= 1.3 prefers `media`.
		videoPath,
		media: {
			screenVideoPath: videoPath,
			cursorCaptureMode: "editable-overlay",
		},
		editor: {
			wallpaper: look.wallpaper,
			shadowIntensity: look.shadowIntensity,
			showBlur: Boolean(look.showBlur),
			showTrimWaveform: true,
			motionBlurAmount: look.motionBlurAmount,
			borderRadius: look.borderRadius,
			padding: look.padding,
			cropRegion: normalizeCrop(look.crop),
			zoomRegions: opts.zoomRegions,
			autoZoomEnabled: false,
			autoFocusAll: false,
			trimRegions: opts.trimRegions ?? [],
			speedRegions: opts.speedRegions ?? [],
			annotationRegions: [...blurs, ...images, ...arrows, ...captions, ...keycaps],
			aspectRatio: look.aspectRatio,
			webcamLayoutPreset: "picture-in-picture",
			webcamMaskShape: "rectangle",
			webcamMirrored: true,
			webcamReactiveZoom: false,
			webcamSizePreset: 25,
			webcamPosition: null,
			exportQuality: "good",
			exportFormat: "mp4",
			gifFrameRate: 15,
			gifLoop: true,
			gifSizePreset: "medium",
			cursorTheme: "default",
		},
	};
}

const round4 = (v: number) => Math.round(v * 10000) / 10000;
const clamp01 = (v: number) => (Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0.5);

/**
 * Normalises cursor telemetry for OpenScreen: finite, sorted, non-negative times; positions
 * clamped to 0-1; consecutive duplicate samples dropped (clicks are always kept).
 */
export function normalizeSamples(samples: CursorSample[]): Required<CursorSample>[] {
	const sorted = samples
		.filter((s) => Number.isFinite(s.timeMs))
		.map((s, i) => ({ s, i }))
		.sort((a, b) => a.s.timeMs - b.s.timeMs || a.i - b.i)
		.map(({ s }) => s);
	const out: Required<CursorSample>[] = [];
	for (const s of sorted) {
		const n: Required<CursorSample> = {
			timeMs: Math.max(0, Math.round(s.timeMs * 10) / 10),
			cx: round4(clamp01(s.cx)),
			cy: round4(clamp01(s.cy)),
			assetId: s.assetId ?? null,
			visible: s.visible ?? true,
			cursorType: s.cursorType ?? "arrow",
			interactionType: s.interactionType ?? "move",
		};
		const prev = out[out.length - 1];
		if (
			prev &&
			n.interactionType === "move" &&
			prev.interactionType === "move" &&
			prev.cx === n.cx &&
			prev.cy === n.cy &&
			prev.cursorType === n.cursorType &&
			prev.visible === n.visible &&
			n.timeMs - prev.timeMs < 1
		) {
			continue;
		}
		out.push(n);
	}
	return out;
}

export function buildCursorData(samples: CursorSample[]) {
	return {
		version: CURSOR_TELEMETRY_VERSION,
		provider: "none" as const,
		samples: normalizeSamples(samples),
		assets: [] as unknown[],
	};
}

export function writeProject(outDir: string, name: string, project: unknown, videoPath: string, cursorData: unknown) {
	const projectPath = path.join(outDir, `${name}.openscreen`);
	fs.writeFileSync(projectPath, JSON.stringify(project, null, 2));
	fs.writeFileSync(`${videoPath}.cursor.json`, JSON.stringify(cursorData));
	return projectPath;
}
