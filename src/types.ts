/** Shared data types. Times are milliseconds relative to the first recorded video frame. */

export interface Viewport {
	width: number;
	height: number;
}

export interface Box {
	x: number;
	y: number;
	width: number;
	height: number;
}

/** OpenScreen zoom depth tier: 1=1.25x, 2=1.5x, 3=1.8x, 4=2.2x, 5=3x, 6=5x. */
export type Depth = 1 | 2 | 3 | 4 | 5 | 6;

/** Mirrors OpenScreen's `CursorRecordingSample` (src/native/contracts.ts). */
export interface CursorSample {
	timeMs: number;
	cx: number;
	cy: number;
	visible?: boolean;
	cursorType?: "arrow" | "pointer" | "text" | null;
	interactionType?: "move" | "click" | "mouseup";
	assetId?: string | null;
}

export type ActionKind =
	| "goto"
	| "click"
	| "select"
	| "drag"
	| "type"
	| "hover"
	| "scroll"
	| "pause"
	| "caption"
	| "press"
	| "move"
	| "zoom"
	| "highlight"
	| "blur"
	| "arrow"
	| "image"
	| "say";

/** One scripted step, as it actually happened during recording. */
export interface ActionRecord {
	kind: ActionKind;
	/** When the action (including cursor travel) started. */
	startMs: number;
	/** When the cursor arrived on the target (== startMs for actions without travel). */
	arriveMs: number;
	/** When the action finished (typing done, click released, ...). */
	endMs: number;
	/** Target bounding box in CSS px of the viewport, if the action had a target. */
	box?: Box;
	/**
	 * Box to zoom onto instead of `box`: the closest ancestor with `data-demoreel-zoom`
	 * (zoom anchor), if any.
	 */
	zoomBox?: Box;
	/** Action wants a zoom (default: click/type yes, hover opt-in). */
	zoom?: boolean | ZoomHint;
	/** Cursor position (viewport px) when the action happened, e.g. the click point. */
	point?: { x: number; y: number };
	label?: string;
	text?: string;
	/** For `press` actions: override whether a keycap HUD overlay is shown for this key. */
	showKey?: boolean;
	/** For `press` actions: how long the keycap HUD stays visible (ms). */
	keyDurationMs?: number;
}

export interface ZoomHint {
	/** Force a depth (1..6) instead of deriving it from the element size. */
	depth?: Depth;
	/** Extra context around the element, as a factor of its size (2 => zoom so 2x the box fits). */
	context?: number;
}

export interface ZoomRegion {
	id: string;
	startMs: number;
	endMs: number;
	depth: Depth;
	/** Stage-normalised focus point (0-1 of the output canvas, as OpenScreen expects). */
	focus: { cx: number; cy: number };
	focusMode?: "manual" | "auto";
	source?: "auto" | "manual";
}

export interface Caption {
	text: string;
	startMs: number;
	endMs: number;
	/** Resolved placement (set by demoreel when the look's captionPosition is "auto"). */
	position?: "top" | "bottom";
	/** Per-caption text animation override (defaults to `look.captionAnimation`). */
	animation?: CaptionAnimation;
}

export type CaptionAnimation = "none" | "fade" | "rise" | "pop" | "slide-left" | "typewriter" | "pulse";

export type ArrowDirection = "up" | "down" | "left" | "right" | "up-right" | "up-left" | "down-right" | "down-left";

export interface CropRegion {
	/** Normalized left offset (0..1). */
	x: number;
	/** Normalized top offset (0..1). */
	y: number;
	/** Normalized width (0..1). */
	width: number;
	/** Normalized height (0..1). */
	height: number;
}

export interface BlurAnnotation {
	startMs: number;
	/** End time in ms, or `"end"` to stay blurred until the end of the recording. */
	endMs: number | "end";
	/** Target DOM element box in viewport CSS px (mapped through stage padding + camera). */
	box?: Box;
	/** Explicit stage-percent rect (`0..100`) if not targeting a DOM element. */
	rect?: { x: number; y: number; width: number; height: number };
	padding?: number;
	type?: "blur" | "mosaic";
	shape?: "rectangle" | "oval";
	color?: "black" | "white";
	intensity?: number;
	blockSize?: number;
	/** `"dom"` = CSS/SVG filter injected on the DOM element (tracks zoom & scroll); `"overlay"` = OpenScreen post-process region. */
	mode?: "dom" | "overlay";
	label?: string;
}

export interface ArrowAnnotation {
	startMs: number;
	endMs: number;
	/** Target DOM element box in viewport CSS px to point at. */
	box?: Box;
	/** Explicit stage-percent rect (`0..100`) if not targeting a DOM element. */
	rect?: { x: number; y: number; width: number; height: number };
	direction: ArrowDirection;
	color?: string;
	strokeWidth?: number;
	/** Arrow box size in percent of canvas width/height (default `9`). */
	size?: number;
	/** `"dom"` = SVG arrow injected in the page (tracks zoom & scroll); `"overlay"` = OpenScreen figure region. */
	mode?: "dom" | "overlay";
	label?: string;
}

export interface ImageAnnotation {
	startMs: number;
	endMs: number | "end";
	/** Data URL (`data:image/...`) or local file path (resolved & embedded when building the project). */
	src: string;
	/** Stage-percent position (`0..100`). */
	x: number;
	y: number;
	/** Stage-percent size (`1..100`). */
	width: number;
	height: number;
	label?: string;
}

/** OpenScreen trim region: the range is cut from the output. */
export interface TrimRegion {
	id: string;
	startMs: number;
	endMs: number;
}

/** OpenScreen speed region: the range plays at `speed`. */
export interface SpeedRegion {
	id: string;
	startMs: number;
	endMs: number;
	speed: number;
}

export interface WordTiming {
	text: string;
	/** Start offset relative to the beginning of this voice cue (ms). */
	offsetMs: number;
	/** Word duration (ms). */
	durationMs: number;
	/** True when estimated proportionally rather than reported natively by the TTS engine. */
	estimated: boolean;
}

export interface VoiceCue {
	id: string;
	text: string;
	/** Recording-clock start time (ms). */
	startMs: number;
	/** Recording-clock end time (ms, `startMs + durationMs`). */
	endMs: number;
	/** Exact synthesized audio duration (ms). */
	durationMs: number;
	/** Relative path to the `.wav` clip inside the output directory (e.g. `voice/cue-01.wav`). */
	audioFile: string;
	/** Word-level timestamps relative to `startMs`. */
	timings: WordTiming[];
	/** Duration of the paired action callback in `scene.say(text, fn)` (ms), if any. */
	actionDurationMs?: number;
}

export interface RecordingResult {
	videoPath: string;
	durationMs: number;
	/** Recorded frame size in device pixels. */
	frameSize: Viewport;
	viewport: Viewport;
	samples: CursorSample[];
	actions: ActionRecord[];
	captions: Caption[];
	blurs?: BlurAnnotation[];
	arrows?: ArrowAnnotation[];
	images?: ImageAnnotation[];
	voiceCues?: VoiceCue[];
	/** Recording-clock times (ms) of every captured screencast frame (= a visual change). */
	frameTimes: number[];
	frameCount: number;
	timings: Record<string, number>;
}
