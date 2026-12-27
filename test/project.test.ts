import { describe, expect, it } from "vitest";
import { boxToStage, stageLayout, toStage, zoomRect } from "../src/layout.ts";
import {
	buildCursorData,
	buildProject,
	DEFAULT_LOOK,
	formatKeycap,
	keycapAnnotations,
	normalizeSamples,
} from "../src/project.ts";
import { validateProject } from "../src/render.ts";
import type { CursorSample } from "../src/types.ts";

describe("normalizeSamples (cursor telemetry)", () => {
	it("sorts, clamps, rounds and fills defaults", () => {
		const samples: CursorSample[] = [
			{ timeMs: 20.04, cx: 1.2, cy: -0.1 },
			{ timeMs: 10, cx: 0.123456, cy: 0.5, interactionType: "click" },
			{ timeMs: Number.NaN, cx: 0.5, cy: 0.5 },
			{ timeMs: -5, cx: Number.NaN, cy: 0.2 },
		];
		const out = normalizeSamples(samples);
		expect(out.map((s) => s.timeMs)).toEqual([0, 10, 20]);
		expect(out[0]).toEqual({
			timeMs: 0,
			cx: 0.5,
			cy: 0.2,
			assetId: null,
			visible: true,
			cursorType: "arrow",
			interactionType: "move",
		});
		expect(out[1].cx).toBe(0.1235);
		expect(out[1].interactionType).toBe("click");
		expect(out[2]).toMatchObject({ cx: 1, cy: 0 });
	});

	it("drops consecutive duplicate moves but keeps clicks", () => {
		const out = normalizeSamples([
			{ timeMs: 10, cx: 0.5, cy: 0.5 },
			{ timeMs: 10.2, cx: 0.5, cy: 0.5 },
			{ timeMs: 10.3, cx: 0.5, cy: 0.5, interactionType: "click" },
			{ timeMs: 10.4, cx: 0.5, cy: 0.5, interactionType: "mouseup" },
			{ timeMs: 500, cx: 0.5, cy: 0.5 },
		]);
		expect(out.map((s) => s.interactionType)).toEqual(["move", "click", "mouseup", "move"]);
	});

	it("keeps sample order for equal timestamps (click before mouseup)", () => {
		const out = normalizeSamples([
			{ timeMs: 5, cx: 0.1, cy: 0.1, interactionType: "click" },
			{ timeMs: 5, cx: 0.1, cy: 0.1, interactionType: "mouseup" },
		]);
		expect(out.map((s) => s.interactionType)).toEqual(["click", "mouseup"]);
	});

	it("buildCursorData wraps samples in OpenScreen's telemetry v2 envelope", () => {
		const d = buildCursorData([{ timeMs: 1, cx: 0.5, cy: 0.5 }]);
		expect(d).toMatchObject({ version: 2, provider: "none", assets: [] });
		expect(d.samples).toHaveLength(1);
	});
});

describe("buildProject + OpenScreen validation", () => {
	const project = buildProject({
		videoPath: "/tmp/demoreel-test/recording.mp4",
		zoomRegions: [
			{
				id: "zoom-1",
				startMs: 100,
				endMs: 2000,
				depth: 2,
				focus: { cx: 0.4, cy: 0.5 },
				focusMode: "manual",
				source: "auto",
			},
		],
		captions: [{ text: "Hello", startMs: 0, endMs: 1500 }],
		trimRegions: [{ id: "trim-1", startMs: 3000, endMs: 4000 }],
		speedRegions: [{ id: "speed-1", startMs: 5000, endMs: 6000, speed: 3 }],
	});

	it("passes OpenScreen's validateProjectData", async () => {
		const v = await validateProject(project as unknown as Record<string, unknown>);
		expect(v.valid).toBe(true);
	});

	it("survives normalizeProjectEditor unchanged (we write what OpenScreen would keep)", async () => {
		const v = await validateProject(project as unknown as Record<string, unknown>);
		expect(v.changedByNormalize).toEqual([]);
		expect(v.media).toMatchObject({ screenVideoPath: "/tmp/demoreel-test/recording.mp4" });
	});

	it("rejects garbage", async () => {
		expect((await validateProject({ version: 2 })).valid).toBe(false);
		expect((await validateProject({ hello: 1 })).valid).toBe(false);
	});

	it("applies look options and caption position", () => {
		const p = buildProject({
			videoPath: "/x.mp4",
			zoomRegions: [],
			captions: [{ text: "t", startMs: 0, endMs: 1 }],
			look: { padding: 10, captionPosition: "top" },
		});
		expect(p.editor.padding).toBe(10);
		expect(p.editor.annotationRegions[0].position.y).toBe(3.5);
		expect(p.editor.wallpaper).toBe(DEFAULT_LOOK.wallpaper);
	});
});

describe("stage layout", () => {
	const vp = { width: 1920, height: 1080 };
	it("padding 40 puts a 16:9 recording on 84% of a 16:9 canvas", () => {
		const l = stageLayout(vp, { padding: 40, aspectRatio: "16:9" });
		expect(l.video.w).toBeCloseTo(0.84);
		expect(l.video.h).toBeCloseTo(0.84);
		expect(l.video.x).toBeCloseTo(0.08);
		expect(toStage(l, vp, { x: 960, y: 540 })).toEqual({ x: 0.5, y: 0.5 });
	});
	it("letterboxes into other aspect ratios", () => {
		const l = stageLayout(vp, { padding: 0, aspectRatio: "1:1" });
		expect(l.video.w).toBeCloseTo(1);
		expect(l.video.h).toBeCloseTo(9 / 16);
		expect(l.video.y).toBeCloseTo((1 - 9 / 16) / 2);
	});
	it("zoomRect scales around the focus", () => {
		const l = stageLayout(vp, { padding: 0, aspectRatio: "16:9" });
		const r = zoomRect(boxToStage(l, vp, { x: 960 - 96, y: 540 - 54, width: 192, height: 108 }), 2, {
			cx: 0.5,
			cy: 0.5,
		});
		expect(r.w).toBeCloseTo(0.15);
		expect(r.x + r.w / 2).toBeCloseTo(0.5);
	});
});

describe("keycap HUD annotations", () => {
	it("formats Playwright key chords into compact keycap labels", () => {
		expect(formatKeycap("Control+k")).toBe("Ctrl + K");
		expect(formatKeycap("Meta+Shift+p")).toBe("⌘ + ⇧ + P");
		expect(formatKeycap("Escape")).toBe("Esc");
		expect(formatKeycap("Enter")).toBe("↵");
	});

	it("stays opt-in by default, supports per-action showKey, and validates cleanly in OpenScreen", async () => {
		const actions = [
			{ kind: "press" as const, startMs: 1000, arriveMs: 1000, endMs: 1000, text: "Control+k", label: "Control+k" },
			{
				kind: "press" as const,
				startMs: 1600,
				arriveMs: 1600,
				endMs: 1600,
				text: "Enter",
				label: "Enter",
				showKey: true,
			},
		];
		expect(keycapAnnotations(actions, DEFAULT_LOOK).map((a) => a.content)).toEqual(["↵"]);

		const all = keycapAnnotations(actions, { ...DEFAULT_LOOK, showKeys: { position: "top-right", durationMs: 1200 } });
		expect(all.map((a) => a.content)).toEqual(["Ctrl + K", "↵"]);
		// First keycap clamps before the second press starts so consecutive shortcuts don't overlap.
		expect(all[0].endMs).toBeLessThan(all[1].startMs);

		const proj = buildProject({
			videoPath: "/tmp/x.mp4",
			zoomRegions: [],
			captions: [{ text: "Quick search", startMs: 500, endMs: 2500 }],
			actions,
			look: { showKeys: true },
		});
		expect(proj.editor.annotationRegions).toHaveLength(3);
		const v = await validateProject(proj);
		expect(v.valid).toBe(true);
		expect(v.changedByNormalize).toEqual([]);
	});
});

describe("OpenScreen blur, arrow, image/watermark, captionAnimation, showBlur, and crop", () => {
	it("builds valid OpenScreen annotations for blur, arrow, image, watermark, captionAnimation, showBlur, and crop", async () => {
		const tinyPng =
			"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
		const proj = buildProject({
			videoPath: "/tmp/x.mp4",
			viewport: { width: 1920, height: 1080 },
			durationMs: 8000,
			zoomRegions: [],
			captions: [{ text: "Animated caption", startMs: 500, endMs: 2500, animation: "rise" }],
			blurs: [
				{
					startMs: 0,
					endMs: "end",
					box: { x: 100, y: 200, width: 320, height: 48 },
					type: "mosaic",
					shape: "rectangle",
					intensity: 18,
					blockSize: 14,
				},
			],
			arrows: [
				{
					startMs: 1000,
					endMs: 3200,
					box: { x: 800, y: 400, width: 120, height: 40 },
					direction: "down-right",
					color: "#38bdf8",
					strokeWidth: 5,
				},
			],
			images: [
				{
					startMs: 2000,
					endMs: 5000,
					src: tinyPng,
					x: 70,
					y: 12,
					width: 20,
					height: 20,
				},
			],
			look: {
				showBlur: true,
				captionAnimation: "fade",
				crop: { x: 0, y: 0.05, width: 1, height: 0.95 },
				watermark: { src: tinyPng, position: "bottom-right", width: 8, height: 6 },
			},
		});

		expect(proj.editor.showBlur).toBe(true);
		expect(proj.editor.cropRegion).toEqual({ x: 0, y: 0.05, width: 1, height: 0.95 });
		// 1 blur + 1 timed image + 1 watermark + 1 arrow + 1 caption = 5 annotations
		expect(proj.editor.annotationRegions).toHaveLength(5);
		expect(proj.editor.annotationRegions.map((a) => a.type)).toEqual(["blur", "image", "image", "figure", "text"]);
		const captionAnn = proj.editor.annotationRegions.find((a) => a.type === "text");
		expect(captionAnn?.style.textAnimation).toBe("rise");

		const v = await validateProject(proj);
		expect(v.valid).toBe(true);
		expect(v.changedByNormalize).toEqual([]);
	});

	it("skips DOM-blurred regions in OpenScreen overlay list and camera-projects zoomed arrows", async () => {
		const { buildMarks } = await import("../src/marks.ts");
		const { stageLayout } = await import("../src/layout.ts");
		const vp = { width: 1280, height: 720 };
		const box = { x: 960, y: 120, width: 120, height: 40 };
		const zoomRegions = [{ id: "zoom-1", startMs: 0, endMs: 4000, depth: 3 as const, focus: { cx: 0.75, cy: 0.25 } }];

		const unzoomed = buildProject({
			videoPath: "/tmp/in.mp4",
			viewport: vp,
			durationMs: 5000,
			zoomRegions: [],
			captions: [],
			blurs: [{ startMs: 0, endMs: "end", box, mode: "dom", label: "api key" }],
			arrows: [{ startMs: 500, endMs: 2500, box, direction: "down-right", label: "deploy" }],
		});
		const zoomed = buildProject({
			videoPath: "/tmp/in.mp4",
			viewport: vp,
			durationMs: 5000,
			zoomRegions,
			captions: [],
			blurs: [{ startMs: 0, endMs: "end", box, mode: "dom", label: "api key" }],
			arrows: [{ startMs: 500, endMs: 2500, box, direction: "down-right", label: "deploy" }],
		});

		// DOM blur is baked into the recording pixels, so OpenScreen should NOT get a duplicate overlay.
		expect(zoomed.editor.annotationRegions.filter((a) => a.type === "blur")).toHaveLength(0);
		const arrowUnzoomed = unzoomed.editor.annotationRegions.find((a) => a.type === "figure");
		const arrowZoomed = zoomed.editor.annotationRegions.find((a) => a.type === "figure");
		expect(arrowUnzoomed).toBeTruthy();
		expect(arrowZoomed).toBeTruthy();
		// When zoomed in on (0.75, 0.25), the target moves toward the centre of the frame, shifting the arrow position.
		expect(arrowZoomed!.position.x).not.toBeCloseTo(arrowUnzoomed!.position.x, 0);

		const marks = buildMarks({
			viewport: vp,
			durationMs: 5000,
			actions: [{ kind: "blur", startMs: 0, arriveMs: 0, endMs: 0, box, label: "api key" }],
			captions: [],
			blurs: [{ startMs: 0, endMs: "end", box, mode: "dom", label: "api key" }],
			arrows: [{ startMs: 500, endMs: 2500, box, direction: "down-right", label: "deploy" }],
			images: [
				{
					startMs: 1000,
					endMs: 3000,
					src: "data:image/png;base64,AA==",
					x: 70,
					y: 10,
					width: 15,
					height: 10,
					label: "badge",
				},
			],
			zoomRegions,
			layout: stageLayout(vp, DEFAULT_LOOK),
			look: DEFAULT_LOOK,
		});
		expect(marks.regions.map((r) => r.kind)).toEqual(expect.arrayContaining(["blur", "arrow", "image"]));
		expect(marks.regions.filter((r) => r.kind === "target")).toHaveLength(0);
	});

	it("placeCaptions prevents overlapping same-slot captions", async () => {
		const { placeCaptions } = await import("../src/marks.ts");
		const res = placeCaptions(
			[
				{ text: "First caption", startMs: 1000, endMs: 3600 },
				{ text: "Second caption", startMs: 2200, endMs: 4800 },
			],
			[],
			"bottom",
		);
		expect(res).toHaveLength(2);
		expect(res[0].endMs).toBe(2160);
		expect(res[1].startMs).toBe(2200);

		// Immediately superseded caption (<80ms visible) is dropped cleanly
		const superseded = placeCaptions(
			[
				{ text: "Superseded", startMs: 1000, endMs: 3000 },
				{ text: "Winner", startMs: 1050, endMs: 3200 },
			],
			[],
			"bottom",
		);
		expect(superseded.map((c) => c.text)).toEqual(["Winner"]);
	});

	it("applies look.crop to stage layout, native aspect ratio, zooms, annotations, and marks (#9)", async () => {
		const { buildMarks } = await import("../src/marks.ts");
		const { deriveZoomRegions } = await import("../src/zoom.ts");
		const vp = { width: 640, height: 360 };
		const crop = { x: 0.5, y: 0, width: 0.5, height: 1 };

		// native aspect ratio reflects cropped dimensions (320x360 => 8/9)
		const native = stageLayout(vp, { padding: 0, aspectRatio: "native", crop });
		expect(native.aspect).toBeCloseTo(320 / 360, 4);
		expect(native.video.x).toBeCloseTo(0, 6);
		expect(native.video.y).toBeCloseTo(0, 6);
		expect(native.video.w).toBeCloseTo(1, 6);
		expect(native.video.h).toBeCloseTo(1, 6);

		// 16:9 with padding=40: cropped 320x360 sits centered at x=0.29..0.71, y=0.08..0.92
		const layout = stageLayout(vp, { padding: 40, aspectRatio: "16:9", crop });
		expect(layout.video.w).toBeCloseTo(0.42, 4);
		expect(layout.video.h).toBeCloseTo(0.84, 4);
		expect(layout.video.x).toBeCloseTo(0.29, 4);
		expect(layout.video.y).toBeCloseTo(0.08, 4);

		// Center of cropped right half (480, 180) maps to stage center (0.5, 0.5)
		const mid = toStage(layout, vp, { x: 480, y: 180 });
		expect(mid.x).toBeCloseTo(0.5, 4);
		expect(mid.y).toBeCloseTo(0.5, 4);

		// Button inside crop at (500, 260, 80x40) vs button outside crop at (40, 40, 80x40)
		const insideBox = { x: 500, y: 260, width: 80, height: 40 };
		const outsideBox = { x: 40, y: 40, width: 80, height: 40 };
		const actions = [
			{
				kind: "click" as const,
				startMs: 500,
				arriveMs: 700,
				endMs: 800,
				box: outsideBox,
				point: { x: 80, y: 60 },
				zoom: true,
				label: "outside",
			},
			{
				kind: "click" as const,
				startMs: 2500,
				arriveMs: 2700,
				endMs: 2800,
				box: insideBox,
				point: { x: 540, y: 280 },
				zoom: true,
				label: "inside",
			},
		];

		// Outside target gets no zoom; inside target zooms using cropped stage coords
		const zooms = deriveZoomRegions(actions, vp, 5000, {}, layout);
		expect(zooms).toHaveLength(1);
		expect(zooms[0].startMs).toBeGreaterThan(2000);
		expect(zooms[0].focus.cx).toBeCloseTo(0.5, 3);

		// Marks omit outside target & click point, and place inside click point using cropped stage coords
		const marks = buildMarks({
			viewport: vp,
			durationMs: 5000,
			actions,
			captions: [],
			blurs: [
				{ startMs: 0, endMs: "end", box: outsideBox, mode: "overlay", label: "out-blur" },
				{ startMs: 0, endMs: "end", box: insideBox, mode: "overlay", label: "in-blur" },
			],
			arrows: [
				{ startMs: 100, endMs: 1000, box: outsideBox, direction: "down", label: "out-arrow" },
				{ startMs: 100, endMs: 1000, box: insideBox, direction: "down", label: "in-arrow" },
			],
			zoomRegions: [],
			layout,
			look: DEFAULT_LOOK,
		});
		expect(marks.points).toHaveLength(1);
		expect(marks.points[0].label).toBe("click inside");
		// (540/640 - 0.5)/0.5 = 0.6875 -> 0.29 + 0.6875*0.42 = 0.57875
		expect(marks.points[0].x).toBeCloseTo(0.5788, 3);
		expect(marks.regions.filter((r) => r.kind === "target").map((r) => r.label)).toEqual(["click inside"]);
		expect(marks.regions.filter((r) => r.kind === "blur").map((r) => r.label)).toEqual(["in-blur"]);
		expect(marks.regions.filter((r) => r.kind === "arrow").map((r) => r.label)).toEqual(["in-arrow"]);

		// buildProject uses the same cropped layout for overlay blur/arrow positions and omits out-of-crop ones
		const proj = buildProject({
			videoPath: "/tmp/in.mp4",
			viewport: vp,
			durationMs: 5000,
			zoomRegions: [],
			captions: [],
			blurs: [
				{ startMs: 0, endMs: "end", box: outsideBox, mode: "overlay", label: "out-blur" },
				{ startMs: 0, endMs: "end", box: insideBox, mode: "overlay", label: "in-blur" },
			],
			arrows: [
				{ startMs: 100, endMs: 1000, box: outsideBox, direction: "down", label: "out-arrow" },
				{ startMs: 100, endMs: 1000, box: insideBox, direction: "down", label: "in-arrow" },
			],
			look: { crop },
		});
		expect(proj.editor.annotationRegions.filter((a) => a.type === "blur")).toHaveLength(1);
		expect(proj.editor.annotationRegions.filter((a) => a.type === "figure")).toHaveLength(1);
		const blurAnn = proj.editor.annotationRegions.find((a) => a.type === "blur")!;
		// insideBox padded by 4 => x=496 -> (496/640 - 0.5)/0.5 = 0.55 -> 0.29 + 0.55*0.42 = 0.521 -> 52.1%
		expect(blurAnn.position.x).toBeCloseTo(52.1, 1);
	});

	it("rezoom --show-keys preserves manual OpenScreen editor edits while applying explicit look overrides (#15)", async () => {
		const fs = await import("node:fs");
		const os = await import("node:os");
		const path = await import("node:path");
		const { compose, rezoom } = await import("../src/compose.ts");
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "demoreel-rezoom-"));
		try {
			const videoPath = path.join(tmp, "recording.mp4");
			fs.writeFileSync(videoPath, "");
			const res = compose({
				name: "demo",
				outDir: tmp,
				videoPath,
				durationMs: 4000,
				frameCount: 30,
				viewport: { width: 1280, height: 720 },
				frameSize: { width: 1280, height: 720 },
				actions: [{ kind: "press", startMs: 1000, arriveMs: 1000, endMs: 1100, text: "Control+K", label: "Control+K" }],
				captions: [],
				samples: [],
				frameTimes: [],
				timings: {},
			});
			// Simulate manual edits in OpenScreen GUI
			const edited = JSON.parse(fs.readFileSync(res.projectPath, "utf8"));
			edited.editor.wallpaper = "#112233";
			edited.editor.padding = 12;
			edited.editor.borderRadius = 24;
			edited.editor.cursorTheme = "minimal";
			fs.writeFileSync(res.projectPath, JSON.stringify(edited, null, 2));

			// rezoom with showKeys should keep all manual editor edits and add the keycap annotation
			const afterKeys = rezoom(tmp, { look: { showKeys: true } });
			expect(afterKeys.project.editor.wallpaper).toBe("#112233");
			expect(afterKeys.project.editor.padding).toBe(12);
			expect(afterKeys.project.editor.borderRadius).toBe(24);
			expect(afterKeys.project.editor.cursorTheme).toBe("minimal");
			expect(afterKeys.project.editor.annotationRegions.some((a) => a.id === "keycap-1")).toBe(true);

			// ... and calculate positions for the picture as it was edited
			edited.editor.padding = 0;
			edited.editor.cropRegion = { x: 0.5, y: 0.5, width: 0.5, height: 0.5 };
			fs.writeFileSync(res.projectPath, JSON.stringify(edited, null, 2));
			const tl = JSON.parse(fs.readFileSync(path.join(tmp, "timeline.json"), "utf8"));
			tl.actions = [
				{
					kind: "click",
					startMs: 500,
					arriveMs: 900,
					endMs: 1000,
					zoom: false,
					point: { x: 960, y: 540 },
					box: { x: 940, y: 520, width: 40, height: 40 },
				},
			];
			fs.writeFileSync(path.join(tmp, "timeline.json"), JSON.stringify(tl));
			const point = rezoom(tmp).marks.points[0];
			expect([point.x, point.y]).toEqual([0.5, 0.5]);
			fs.writeFileSync(
				res.projectPath,
				JSON.stringify({ ...edited, editor: { ...edited.editor, padding: 12 } }, null, 2),
			);

			// rezoom with an explicit look override (e.g. crop + padding) updates only those fields
			const afterOverride = rezoom(tmp, { look: { padding: 25, crop: { x: 0.1, y: 0, width: 0.8, height: 1 } } });
			expect(afterOverride.project.editor.wallpaper).toBe("#112233");
			expect(afterOverride.project.editor.borderRadius).toBe(24);
			expect(afterOverride.project.editor.padding).toBe(25);
			expect(afterOverride.project.editor.cropRegion).toEqual({ x: 0.1, y: 0, width: 0.8, height: 1 });
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("rezoom merges partial trimIdle options with existing scenario trimIdle settings (#33)", async () => {
		const fs = await import("node:fs");
		const os = await import("node:os");
		const path = await import("node:path");
		const { compose, rezoom } = await import("../src/compose.ts");
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "demoreel-rezoom-trim-"));
		try {
			const videoPath = path.join(tmp, "recording.mp4");
			fs.writeFileSync(videoPath, "");
			compose({
				name: "demo",
				outDir: tmp,
				videoPath,
				durationMs: 10000,
				frameCount: 30,
				viewport: { width: 640, height: 360 },
				frameSize: { width: 640, height: 360 },
				actions: [
					{ kind: "click", startMs: 500, arriveMs: 700, endMs: 800, box: { x: 10, y: 10, width: 40, height: 20 } },
					{ kind: "click", startMs: 7000, arriveMs: 7200, endMs: 7300, box: { x: 10, y: 10, width: 40, height: 20 } },
				],
				captions: [],
				samples: [],
				frameTimes: [],
				timings: {},
				trimIdle: { mode: "speed", speed: 4, minMs: 1500, keepMs: 600 },
			});

			// Partial override (e.g. MCP ignoreFrames or CLI --idle-options) preserves existing trimIdle options.
			const withIgnore = rezoom(tmp, { trimIdle: { ignoreFrames: true } });
			expect(withIgnore.timeline.options.trimIdle).toEqual({
				mode: "speed",
				speed: 4,
				minMs: 1500,
				keepMs: 600,
				ignoreFrames: true,
			});
			expect(withIgnore.timeline.trimRegions).toHaveLength(0);
			expect(withIgnore.timeline.speedRegions).toHaveLength(2);

			// Empty object override (e.g. CLI --trim-idle or MCP trimIdle: true) also preserves existing options.
			const withEmpty = rezoom(tmp, { trimIdle: {} });
			expect(withEmpty.timeline.options.trimIdle).toEqual({
				mode: "speed",
				speed: 4,
				minMs: 1500,
				keepMs: 600,
				ignoreFrames: true,
			});

			// Explicit false still disables idle trimming.
			const disabled = rezoom(tmp, { trimIdle: false });
			expect(disabled.timeline.options.trimIdle).toBe(false);
			expect(disabled.timeline.trimRegions).toHaveLength(0);
			expect(disabled.timeline.speedRegions).toHaveLength(0);
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});
});
