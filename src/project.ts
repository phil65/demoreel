/**
 * Writes an OpenScreen v2 project (`*.openscreen`) plus the cursor sidecar
 * (`<video>.cursor.json`, the file OpenScreen's main process reads in
 * electron/ipc/handlers.ts::readCursorRecordingFile).
 */
import fs from "node:fs";
import path from "node:path";
import type { ActionRecord, Caption, CursorSample, SpeedRegion, TrimRegion, ZoomRegion } from "./types.ts";

export const PROJECT_VERSION = 2;
export const CURSOR_TELEMETRY_VERSION = 2;

export type KeyHudPosition = "bottom-right" | "top-right" | "bottom-left" | "top-left";

export interface KeyHudOptions {
	/** Corner where shortcut keycap badges appear (default "bottom-right"). */
	position?: KeyHudPosition;
	/** How long each keycap stays visible (ms, default 1100). */
	durationMs?: number;
	/** Font size in px (default 24). */
	fontSize?: number;
}

export interface LookOptions {
	/** Wallpaper: "#hex", CSS gradient, or one of OpenScreen's "/wallpapers/wallpaperN.jpg". */
	wallpaper: string;
	/** 0-100; 40 => the recording covers 84% of the canvas. */
	padding: number;
	borderRadius: number;
	shadowIntensity: number;
	motionBlurAmount: number;
	/** "16:9", "9:16", "1:1", "4:3", "4:5", "16:10", "10:16" or "native". */
	aspectRatio: string;
	/** Where captions sit; "auto" (default) = bottom, unless that covers an active target. */
	captionPosition: "auto" | "bottom" | "top";
	captionFontSize: number;
	/** Show floating keycap pills for `scene.press()` shortcuts (default false). */
	showKeys?: boolean | KeyHudOptions;
}

export const DEFAULT_LOOK: LookOptions = {
	wallpaper: "linear-gradient(135deg, #1f2a6b 0%, #5b3fa8 55%, #c0589b 100%)",
	padding: 40,
	borderRadius: 14,
	shadowIntensity: 0.6,
	motionBlurAmount: 0.2,
	aspectRatio: "16:9",
	captionPosition: "auto",
	captionFontSize: 30,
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
		const endMs = nextStart !== undefined ? Math.max(a.startMs + 250, Math.min(desiredEnd, nextStart - 60)) : desiredEnd;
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

export function captionAnnotations(captions: Caption[], look: LookOptions = DEFAULT_LOOK) {
	return captions.map((c, i) => {
		const r = captionRect(c.position ?? look.captionPosition);
		return {
		id: `annotation-${i + 1}`,
		startMs: Math.round(c.startMs),
		endMs: Math.round(c.endMs),
		type: "text",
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
			textAnimation: "none",
		},
		zIndex: i + 1,
		};
	});
}

export interface BuildProjectOptions {
	videoPath: string;
	zoomRegions: ZoomRegion[];
	captions: Caption[];
	actions?: ActionRecord[];
	trimRegions?: TrimRegion[];
	speedRegions?: SpeedRegion[];
	look?: Partial<LookOptions>;
}

export type OpenScreenProject = ReturnType<typeof buildProject>;

export function buildProject(opts: BuildProjectOptions) {
	const look = { ...DEFAULT_LOOK, ...opts.look };
	const videoPath = path.resolve(opts.videoPath);
	const captions = captionAnnotations(opts.captions, look);
	const keycaps = keycapAnnotations(opts.actions ?? [], look, captions.length + 1);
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
			showBlur: false,
			showTrimWaveform: true,
			motionBlurAmount: look.motionBlurAmount,
			borderRadius: look.borderRadius,
			padding: look.padding,
			cropRegion: { x: 0, y: 0, width: 1, height: 1 },
			zoomRegions: opts.zoomRegions,
			autoZoomEnabled: false,
			autoFocusAll: false,
			trimRegions: opts.trimRegions ?? [],
			speedRegions: opts.speedRegions ?? [],
			annotationRegions: [...captions, ...keycaps],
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
