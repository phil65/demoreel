/**
 * Turns a recording's timeline into the derived outputs: zoom regions, idle trims, the
 * OpenScreen project and framesheet marks. Used by `recordScenario` and `demoreel rezoom`
 * (which re-runs it from timeline.json without recording again).
 */
import fs from "node:fs";
import path from "node:path";
import { deriveIdleRegions, type IdleOptions, sourceToOutputMs } from "./idle.ts";
import { stageLayout } from "./layout.ts";
import { buildMarks, type Marks, placeCaptions, targetRects } from "./marks.ts";
import { type MusicConfig, type MusicInput, normalizeMusicConfig } from "./music.ts";
import { buildCursorData, buildProject, DEFAULT_LOOK, type LookOptions } from "./project.ts";
import type { CursorStyle } from "./render.ts";
import type {
	ActionRecord,
	ArrowAnnotation,
	BlurAnnotation,
	Caption,
	CursorSample,
	ImageAnnotation,
	SpeedRegion,
	TrimRegion,
	Viewport,
	VoiceCue,
	ZoomRegion,
} from "./types.ts";
import type { VoiceConfig } from "./voice.ts";
import { deriveZoomRegions, type ZoomOptions } from "./zoom.ts";

export const TIMELINE_VERSION = 1;

/** `timeline.json`: the agent-facing record of a run. Times in ms of the recording. */
export interface Timeline {
	version: number;
	scenario: string;
	createdAt: string;
	durationMs: number;
	/** Duration of the rendered video (after trim / speed regions). */
	outputDurationMs: number;
	frameCount: number;
	viewport: Viewport;
	frameSize: Viewport;
	options: {
		zoom: Partial<ZoomOptions>;
		look: Partial<LookOptions>;
		trimIdle: Partial<IdleOptions> | false;
		cursor?: CursorStyle;
		voice?: Omit<VoiceConfig, "apiKey">;
		music?: Omit<MusicConfig, "apiKey">;
		/** The scenario has a `stage`: its rectangles in percent are percent of the recording there. */
		stage?: true;
	};
	actions: ActionRecord[];
	zoomRegions: ZoomRegion[];
	trimRegions: TrimRegion[];
	speedRegions: SpeedRegion[];
	captions: Caption[];
	blurs?: BlurAnnotation[];
	arrows?: ArrowAnnotation[];
	images?: ImageAnnotation[];
	voiceCues?: VoiceCue[];
	timings: Record<string, number>;
	files: { recording: string; cursor: string; project: string; marks: string; video: string; vtt?: string };
	/** Recording-clock times of captured frames (visual changes). */
	frameTimes: number[];
}

export interface ComposeInput {
	name: string;
	outDir: string;
	/** Base directory for resolving relative image/watermark paths (scenario file directory). */
	baseDir?: string;
	videoPath: string;
	durationMs: number;
	frameCount: number;
	viewport: Viewport;
	frameSize: Viewport;
	actions: ActionRecord[];
	captions: Caption[];
	blurs?: BlurAnnotation[];
	arrows?: ArrowAnnotation[];
	images?: ImageAnnotation[];
	voiceCues?: VoiceCue[];
	samples: CursorSample[];
	frameTimes: number[];
	timings: Record<string, number>;
	zoom?: Partial<ZoomOptions>;
	look?: Partial<LookOptions>;
	trimIdle?: Partial<IdleOptions> | boolean;
	cursor?: CursorStyle;
	voice?: VoiceConfig;
	music?: MusicInput;
	stage?: boolean;
}

export interface ComposeResult {
	timeline: Timeline;
	timelinePath: string;
	projectPath: string;
	marksPath: string;
	marks: Marks;
	project: ReturnType<typeof buildProject>;
}

const LOOK_TO_EDITOR_FIELD: Partial<Record<keyof LookOptions, keyof ReturnType<typeof buildProject>["editor"]>> = {
	wallpaper: "wallpaper",
	padding: "padding",
	borderRadius: "borderRadius",
	shadowIntensity: "shadowIntensity",
	showBlur: "showBlur",
	motionBlurAmount: "motionBlurAmount",
	crop: "cropRegion",
	aspectRatio: "aspectRatio",
};

export function compose(
	input: ComposeInput,
	opts: { keepProjectFrom?: string; lookOverrides?: Partial<LookOptions> } = {},
): ComposeResult {
	const look = { ...DEFAULT_LOOK, ...input.look };
	const layout = stageLayout(input.viewport, look);
	const zoomRegions = deriveZoomRegions(input.actions, input.viewport, input.durationMs, input.zoom, layout);
	const captions = placeCaptions(
		input.captions.map(({ position: _p, ...c }) => c),
		targetRects({ actions: input.actions, viewport: input.viewport, layout, zoomRegions }),
		look.captionPosition,
	);
	const voiceCues = input.voiceCues ?? [];
	const idleOpts = input.trimIdle === true ? {} : input.trimIdle || null;
	const { trimRegions, speedRegions } = idleOpts
		? deriveIdleRegions(
				{
					durationMs: input.durationMs,
					actions: input.actions,
					captions: input.captions,
					voiceCues,
					samples: input.samples,
					zoomRegions,
					frameTimes: input.frameTimes,
				},
				idleOpts,
			)
		: { trimRegions: [], speedRegions: [] };

	const projectPath = path.join(input.outDir, `${input.name}.openscreen`);
	const resolvedImages = (input.images ?? []).map((img) => ({
		...img,
		src:
			img.src.startsWith("data:") || path.isAbsolute(img.src)
				? img.src
				: path.resolve(input.baseDir ?? process.cwd(), img.src),
	}));
	const resolvedLook = look.watermark
		? {
				...look,
				watermark: {
					...look.watermark,
					src:
						look.watermark.src.startsWith("data:") || path.isAbsolute(look.watermark.src)
							? look.watermark.src
							: path.resolve(input.baseDir ?? process.cwd(), look.watermark.src),
				},
			}
		: look;
	let project = buildProject({
		videoPath: input.videoPath,
		zoomRegions,
		captions,
		blurs: input.blurs,
		arrows: input.arrows,
		images: resolvedImages,
		actions: input.actions,
		trimRegions,
		speedRegions,
		look: resolvedLook,
		viewport: input.viewport,
		durationMs: input.durationMs,
		baseDir: input.baseDir,
	});
	if (opts.keepProjectFrom && fs.existsSync(opts.keepProjectFrom)) {
		// rezoom: keep edits made in OpenScreen, replace only derived regions + explicitly overridden look fields.
		const prev = JSON.parse(fs.readFileSync(opts.keepProjectFrom, "utf8"));
		const editor = {
			...prev.editor,
			zoomRegions,
			trimRegions,
			speedRegions,
			annotationRegions: project.editor.annotationRegions,
		};
		if (opts.lookOverrides) {
			for (const [k, v] of Object.entries(opts.lookOverrides)) {
				if (v === undefined) continue;
				const editorKey = LOOK_TO_EDITOR_FIELD[k as keyof LookOptions];
				if (editorKey) editor[editorKey] = project.editor[editorKey];
			}
		}
		// The recording of this directory, which may be a copy or have been moved.
		const { videoPath, media } = project;
		project = {
			...prev,
			videoPath,
			media: { ...media, ...prev.media, screenVideoPath: media.screenVideoPath },
			editor,
		};
	}
	fs.writeFileSync(projectPath, JSON.stringify(project, null, 2));
	const cursorPath = `${input.videoPath}.cursor.json`;
	fs.writeFileSync(cursorPath, JSON.stringify(buildCursorData(input.samples)));

	const marks = buildMarks({
		viewport: input.viewport,
		durationMs: input.durationMs,
		actions: input.actions,
		captions,
		blurs: input.blurs,
		arrows: input.arrows,
		images: resolvedImages,
		voiceCues,
		zoomRegions,
		trimRegions,
		speedRegions,
		layout,
		look: resolvedLook,
	});
	const marksPath = path.join(input.outDir, "marks.json");
	fs.writeFileSync(marksPath, JSON.stringify(marks, null, 1));

	// Never persist secret apiKey into timeline.json.
	const safeVoice = input.voice ? (({ apiKey: _k, ...rest }) => rest)(input.voice) : undefined;
	const normMusic = normalizeMusicConfig(input.music);
	const safeMusic = normMusic
		? (({ apiKey: _k, ...rest }) => ({
				...rest,
				...(rest.src && !/^https?:\/\//i.test(rest.src) && !path.isAbsolute(rest.src)
					? { src: path.resolve(input.baseDir ?? process.cwd(), rest.src) }
					: {}),
			}))(normMusic)
		: undefined;
	const timeline: Timeline = {
		version: TIMELINE_VERSION,
		scenario: input.name,
		createdAt: new Date().toISOString(),
		durationMs: Math.round(input.durationMs),
		outputDurationMs: Math.round(sourceToOutputMs(input.durationMs, trimRegions, speedRegions)),
		frameCount: input.frameCount,
		viewport: input.viewport,
		frameSize: input.frameSize,
		options: {
			zoom: input.zoom ?? {},
			look: input.look
				? {
						...input.look,
						...(resolvedLook.watermark ? { watermark: resolvedLook.watermark } : {}),
					}
				: {},
			trimIdle: idleOpts ?? false,
			...(input.cursor ? { cursor: input.cursor } : {}),
			...(safeVoice ? { voice: safeVoice } : {}),
			...(safeMusic ? { music: safeMusic } : {}),
			...(input.stage ? { stage: true as const } : {}),
		},
		actions: input.actions.map(roundAction),
		zoomRegions,
		trimRegions,
		speedRegions,
		captions: captions.map((c) => ({ ...c, startMs: Math.round(c.startMs), endMs: Math.round(c.endMs) })),
		...(input.blurs?.length ? { blurs: input.blurs } : {}),
		...(input.arrows?.length ? { arrows: input.arrows } : {}),
		...(resolvedImages.length ? { images: resolvedImages } : {}),
		...(voiceCues.length
			? { voiceCues: voiceCues.map((c) => ({ ...c, startMs: Math.round(c.startMs), endMs: Math.round(c.endMs) })) }
			: {}),
		timings: input.timings,
		files: {
			recording: path.basename(input.videoPath),
			cursor: path.basename(cursorPath),
			project: path.basename(projectPath),
			marks: path.basename(marksPath),
			video: `${input.name}.mp4`,
			...(voiceCues.length && safeVoice?.captions !== "off" ? { vtt: `${input.name}.vtt` } : {}),
		},
		frameTimes: input.frameTimes,
	};
	const timelinePath = path.join(input.outDir, "timeline.json");
	fs.writeFileSync(timelinePath, JSON.stringify(timeline, null, 1));
	return { timeline, timelinePath, projectPath, marksPath, marks, project };
}

const r1 = (v: number) => Math.round(v * 10) / 10;

function roundAction(a: ActionRecord): ActionRecord {
	const box = (b?: { x: number; y: number; width: number; height: number }) =>
		b && { x: r1(b.x), y: r1(b.y), width: r1(b.width), height: r1(b.height) };
	return {
		...a,
		startMs: Math.round(a.startMs),
		arriveMs: Math.round(a.arriveMs),
		endMs: Math.round(a.endMs),
		...(a.box ? { box: box(a.box) } : {}),
		...(a.zoomBox ? { zoomBox: box(a.zoomBox) } : {}),
		...(a.point ? { point: { x: r1(a.point.x), y: r1(a.point.y) } } : {}),
	};
}

export function readTimeline(dir: string): Timeline {
	const p = path.join(dir, "timeline.json");
	if (!fs.existsSync(p)) throw new Error(`${p} not found (run \`demoreel run\` first)`);
	return JSON.parse(fs.readFileSync(p, "utf8"));
}

/** The rendered video and marks of an output directory (a run's or a stage's). */
export function outputFiles(dir: string): { name: string; video: string; marks: string } {
	const stage = path.join(dir, "stage.json");
	if (fs.existsSync(stage)) {
		const { name = path.basename(path.resolve(dir)) } = JSON.parse(fs.readFileSync(stage, "utf8")) as { name?: string };
		return { name, video: path.join(dir, `${name}.mp4`), marks: path.join(dir, "marks.json") };
	}
	const tl = readTimeline(dir);
	return {
		name: tl.scenario,
		video: path.join(dir, tl.files?.video ?? `${tl.scenario}.mp4`),
		marks: path.join(dir, tl.files?.marks ?? "marks.json"),
	};
}

/** Padding, crop and aspect ratio as they are in the kept project: zooms and marks are positions on that picture. */
function editedGeometry(projectPath: string): Partial<LookOptions> {
	if (!fs.existsSync(projectPath)) return {};
	const { padding, cropRegion, aspectRatio } = JSON.parse(fs.readFileSync(projectPath, "utf8")).editor ?? {};
	return {
		...(typeof padding === "number" ? { padding } : {}),
		...(cropRegion ? { crop: cropRegion } : {}),
		...(typeof aspectRatio === "string" ? { aspectRatio } : {}),
	};
}

/** Re-derives zoom / idle regions, project and marks from an output dir's timeline.json. */
export function rezoom(
	dir: string,
	overrides: {
		zoom?: Partial<ZoomOptions>;
		trimIdle?: Partial<IdleOptions> | boolean;
		look?: Partial<LookOptions>;
		cursor?: CursorStyle;
	} = {},
): ComposeResult {
	const tl = readTimeline(dir);
	const recording = path.join(dir, tl.files?.recording ?? "recording.mp4");
	const cursorFile = `${recording}.cursor.json`;
	const samples: CursorSample[] = fs.existsSync(cursorFile)
		? JSON.parse(fs.readFileSync(cursorFile, "utf8")).samples
		: [];
	const prevTrim = tl.options?.trimIdle && typeof tl.options.trimIdle === "object" ? tl.options.trimIdle : {};
	const trimIdle =
		overrides.trimIdle === undefined
			? tl.options?.trimIdle
			: overrides.trimIdle === false
				? false
				: overrides.trimIdle === true
					? { ...prevTrim }
					: { ...prevTrim, ...overrides.trimIdle };
	const projectPath = path.join(dir, `${tl.scenario}.openscreen`);
	const cursor = overrides.cursor ?? tl.options?.cursor;
	return compose(
		{
			name: tl.scenario,
			outDir: dir,
			videoPath: recording,
			durationMs: tl.durationMs,
			frameCount: tl.frameCount,
			viewport: tl.viewport,
			frameSize: tl.frameSize,
			actions: tl.actions,
			captions: tl.captions,
			blurs: tl.blurs,
			arrows: tl.arrows,
			images: tl.images,
			voiceCues: tl.voiceCues,
			samples,
			frameTimes: tl.frameTimes ?? [],
			timings: tl.timings,
			zoom: { ...tl.options?.zoom, ...overrides.zoom },
			look: { ...tl.options?.look, ...editedGeometry(projectPath), ...overrides.look },
			trimIdle: trimIdle ?? false,
			cursor,
			voice: tl.options?.voice,
			music: tl.options?.music,
			stage: tl.options?.stage,
		},
		{ keepProjectFrom: projectPath, lookOverrides: overrides.look },
	);
}
