import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { Timeline } from "../src/compose.ts";
import { boxToStage, stageLayout } from "../src/layout.ts";
import { DEFAULT_LOOK, type LookOptions } from "../src/project.ts";
import { type LoadedScreen, loadStage, planStage } from "../src/stage.ts";
import {
	cameraPath,
	devicePoints,
	frameView,
	type Placement,
	pointOnScreen,
	project,
	screenPlane,
	screenView,
	type Vec3,
} from "../src/stage-camera.ts";
import { parseStage, scenarioStage, stageJsonSchema, type StageSpec } from "../src/stage-spec.ts";
import type { ActionRecord } from "../src/types.ts";

const ASPECT = 16 / 9;
const laptop: Placement = { frame: "laptop", width: 3.2, height: 1.8, position: [-1, 0, -1], yaw: 12, scale: 1 };
const phone: Placement = { frame: "phone", width: 0.7, height: 1.5, position: [2, 0, 0.6], yaw: -20, scale: 1 };

describe("stage camera", () => {
	it("maps screen corners consistently", () => {
		const s = screenPlane(laptop);
		const [a, b] = [pointOnScreen(s, 0, 0), pointOnScreen(s, 1, 1)];
		expect(Math.hypot(...a.map((v, i) => v - b[i]))).toBeCloseTo(Math.hypot(3.2, 1.8), 6);
		expect(a[1]).toBeGreaterThan(b[1]); // v runs downwards
		expect(s.normal[1]).toBeGreaterThan(0); // leans back
		expect(s.normal[0]).toBeGreaterThan(0); // turned towards +x
	});
	it("frames everything inside the margin, from any side", () => {
		const points = [...devicePoints(laptop), ...devicePoints(phone)];
		for (const yaw of [-50, 0, 35]) {
			const v = frameView(points, yaw, 12, ASPECT, 0.1);
			const at = points.map((p) => project(v, ASPECT, p));
			for (const p of at) {
				expect(p).not.toBeNull();
				for (const c of [p!.x, p!.y]) {
					expect(c).toBeGreaterThan(0.1 - 1e-3);
					expect(c).toBeLessThan(0.9 + 1e-3);
				}
			}
			// ... and not smaller than needed: some point touches the margin
			expect(Math.min(...at.flatMap((p) => [p!.x, p!.y, 1 - p!.x, 1 - p!.y]))).toBeLessThan(0.101);
		}
	});
	it("looks at the target, closer with more zoom", () => {
		const s = screenPlane(phone);
		const one = screenView(s, { u: 0.3, v: 0.2, yaw: 10, pitch: 4, zoom: 1 }, ASPECT);
		const two = screenView(s, { u: 0.3, v: 0.2, yaw: 10, pitch: 4, zoom: 2 }, ASPECT);
		const p = project(two, ASPECT, pointOnScreen(s, 0.3, 0.2));
		expect(p!.x).toBeCloseTo(0.5, 6);
		expect(p!.y).toBeCloseTo(0.5, 6);
		expect(one.distance / two.distance).toBeCloseTo(2, 6);
	});
	it("moves the same way at any frame rate and settles", () => {
		const view = (x: number) => ({ target: [x, 1, 0] as Vec3, yaw: 0, pitch: 5, distance: 5 });
		const keys = [
			{ atMs: 0, view: view(0) },
			{ atMs: 1000, view: view(2) },
		];
		const a = cameraPath(keys, 120, 30, 0);
		const b = cameraPath(keys, 240, 60, 0);
		expect(a[29].target[0]).toBe(0);
		expect(a[60].target[0]).toBeCloseTo(b[120].target[0], 1);
		expect(a[119].target[0]).toBeCloseTo(2, 1);
		for (let i = 1; i < a.length; i++) expect(a[i].target[0]).toBeGreaterThanOrEqual(a[i - 1].target[0] - 1e-9); // no overshoot
	});
});

describe("stage format", () => {
	it("reports every problem with its path", () => {
		expect(() => parseStage({ screens: { a: { source: "x", frame: "tv" } }, camera: [{ at: 0, zom: 2 }] })).toThrow(
			/screens\.a\.frame[\s\S]*camera/,
		);
		expect(() => parseStage({ screens: {} })).toThrow(/at least one screen/);
		expect(() => parseStage({ screens: { all: { source: "x" } } })).toThrow(/reserved/);
		expect(() => parseStage({ screens: { a: { source: "x" } }, name: "../evil" })).toThrow(/plain file name/);
		expect(parseStage({ screens: { a: { source: "x" } }, name: "clip@2x (1)" }).name).toBe("clip@2x (1)");
	});
	it("expands a scenario's stage option", () => {
		expect(scenarioStage("demo", true)).toEqual({ name: "demo", screens: { screen: { source: "." } } });
		expect(scenarioStage("demo", { frame: "phone", background: "light" })).toEqual({
			name: "demo",
			background: "light",
			screens: { screen: { source: ".", frame: "phone" } },
		});
		expect(() => scenarioStage("demo", { screens: {} } as never)).toThrow(/scenario\.stage/);
	});
	it("schema/stage.schema.json is up to date (bun run schema)", () => {
		const file = path.join(import.meta.dirname, "../schema/stage.schema.json");
		expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(JSON.parse(JSON.stringify(stageJsonSchema())));
	});
	it("loads json, modules and bare directories", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "demoreel-stage-"));
		const spec = { screens: { a: { source: "./x.mp4" } } };
		fs.writeFileSync(path.join(dir, "duo.stage.json"), JSON.stringify(spec));
		fs.writeFileSync(path.join(dir, "mod.stage.mjs"), `export default ${JSON.stringify(spec)};`);
		expect(await loadStage(path.join(dir, "duo.stage.json"))).toMatchObject({ spec: { name: "duo" }, baseDir: dir });
		expect(await loadStage(path.join(dir, "mod.stage.mjs"))).toMatchObject({ spec: { name: "mod", ...spec } });
		fs.writeFileSync(path.join(dir, "timeline.json"), JSON.stringify({ scenario: "demo" }));
		// the flat video of a run stays untouched
		expect(await loadStage(dir)).toMatchObject({ spec: { name: "demo-stage" }, outDir: path.join(dir, "stage") });
		fs.writeFileSync(path.join(dir, "broken.json"), "{");
		await expect(loadStage(path.join(dir, "broken.json"))).rejects.toThrow(/not valid JSON/);
	});
});

const action = (kind: ActionRecord["kind"], at: number, label?: string): ActionRecord => ({
	kind,
	startMs: at - 400,
	arriveMs: at,
	endMs: at + 200,
	box: { x: 200, y: 100, width: 200, height: 50 },
	point: { x: 300, y: 125 },
	zoom: true,
	...(label ? { label } : {}),
});

function recording(
	actions: ActionRecord[],
	extra: Partial<Timeline> = {},
	size = { width: 1920, height: 1080 },
): LoadedScreen {
	const timeline = {
		scenario: "t",
		durationMs: 6000,
		viewport: size,
		frameSize: size,
		options: {},
		actions,
		zoomRegions: [],
		trimRegions: [],
		speedRegions: [],
		captions: [],
		...extra,
	} as unknown as Timeline;
	return { kind: "recording", file: "/r.mp4", dir: "/r", ...size, durationMs: 6000, timeline, samples: [] };
}

const upright = { width: 780, height: 1688 };
const duo = (
	camera?: StageSpec["camera"],
	startAt: StageSpec["screens"][string]["startAt"] = "laptop:add task",
): StageSpec => ({
	screens: { laptop: { source: "a" }, phone: { source: "b", startAt } },
	camera,
});
const loaded = () => ({
	laptop: recording([action("click", 3000, "add task")], {
		zoomRegions: [{ id: "z", startMs: 2500, endMs: 4000, depth: 3, focus: { cx: 0.2, cy: 0.2 }, source: "auto" }],
	}),
	phone: recording([action("click", 2000, "complete")], {}, upright),
});

describe("planStage", () => {
	it("picks devices, starts a screen when another one's action is done and covers both", () => {
		const { plan, durationMs, marks } = planStage(duo(), loaded());
		expect(plan.screens.map((s) => s.placement.frame)).toEqual(["laptop", "phone"]);
		expect(plan.screens[1].startMs).toBe(3200);
		expect(durationMs).toBe(3200 + 6000 + 1600);
		expect(plan.frames).toBe(Math.round((durationMs / 1000) * 30));
		expect(plan.camera).toHaveLength(plan.frames);
		expect(marks.regions.find((r) => r.label === "phone: click complete")?.start).toBe(5.2);
		expect(plan.screens.map((s) => s.cursor.show)).toEqual([false, false]); // no samples
	});
	it("follows the recorded zooms and keeps the target in the picture", () => {
		const { marks } = planStage(duo(), loaded());
		expect(marks.regions.filter((r) => r.kind === "camera").map((r) => r.label)).toEqual([
			"camera all",
			"camera laptop",
			"camera laptop add task",
			"camera phone",
			"camera all",
		]);
		const click = marks.points.find((p) => p.label === "laptop: click add task")!;
		const target = marks.regions.find((r) => r.label === "laptop: click add task")!;
		expect(click.x).toBeGreaterThan(target.x!);
		expect(click.x).toBeLessThan(target.x! + target.w!);
		expect(target.x).toBeGreaterThan(0.2);
		expect(target.x! + target.w!).toBeLessThan(0.8);
	});
	it("maps times through trims", () => {
		const l = loaded();
		l.laptop.timeline!.trimRegions = [{ id: "t", startMs: 500, endMs: 1500 }];
		expect(planStage(duo(), l).plan.screens[1].startMs).toBe(2200);
	});
	it("arrives before a labelled action and respects explicit cues", () => {
		const { marks, durationMs } = planStage(
			duo([
				{ at: 0, focus: "all" },
				{ at: "laptop:add task", target: "add task", yaw: 5 },
				{ at: "phone:start", offset: 300, focus: "phone" },
			]),
			loaded(),
		);
		const cams = marks.regions.filter((r) => r.kind === "camera");
		expect(cams.map((r) => [r.start, r.label])).toEqual([
			[0, "camera all"],
			[2, "camera laptop add task"],
			[3.5, "camera phone"],
		]);
		expect(durationMs).toBe(9200);
	});
	it("reaches a cue at the end and finishes the move", () => {
		const { durationMs, marks } = planStage(duo([{ at: 0 }, { at: "end", focus: "all", yaw: 14 }]), loaded());
		expect(durationMs).toBe(9200 + 2100);
		expect(marks.regions.filter((r) => r.kind === "camera").at(-1)).toMatchObject({ start: 9.2, end: 11.3 });
	});
	it("keeps cues in order in very short clips", () => {
		const short = recording([]);
		short.durationMs = 1200;
		const { marks } = planStage({ screens: { a: { source: "a" } } }, { a: short });
		expect(marks.regions.filter((r) => r.kind === "camera").map((r) => r.label)).toEqual([
			"camera all",
			"camera a",
			"camera all",
		]);
	});
	it("never drops explicit cues and gives chained close-ups their turn", () => {
		const cams = (camera: StageSpec["camera"], l = loaded()) =>
			planStage(duo(camera), l)
				.marks.regions.filter((r) => r.kind === "camera")
				.map((r) => [r.start, r.label]);
		expect(
			cams([{ at: 0 }, { at: 1000, focus: "laptop", yaw: -35 }, { at: 1700, focus: "laptop", target: "add task" }]),
		).toEqual([
			[0, "camera all"],
			[1, "camera laptop"],
			[1.7, "camera laptop add task"],
		]);
		const l = loaded();
		l.laptop.timeline!.actions = [action("type", 2850, "one"), action("click", 3600, "two")];
		l.laptop.timeline!.zoomRegions = [
			{ id: "z1", startMs: 2000, endMs: 3199, depth: 3, focus: { cx: 0.2, cy: 0.2 }, source: "auto" },
			{ id: "z2", startMs: 3200, endMs: 5000, depth: 3, focus: { cx: 0.2, cy: 0.2 }, source: "auto" },
		];
		expect(
			planStage(
				{ screens: duo(undefined, 0).screens, camera: [{ at: 2300, focus: "laptop", follow: true }] },
				{ ...l, phone: loaded().phone },
				30,
			)
				.marks.regions.filter((r) => r.kind === "camera")
				.map((r) => [r.start, r.label]),
		).toEqual([
			[2.3, "camera laptop one"],
			[3.05, "camera laptop two"], // not before "one" is done
			[5, "camera laptop"],
		]);
	});
	it("looks at the screen whose action a cue names", () => {
		const { marks } = planStage(duo([{ at: 0 }, { at: "complete", follow: true }]), loaded());
		expect(marks.regions.filter((r) => r.kind === "camera").map((r) => r.label)).toEqual([
			"camera all",
			"camera phone",
		]);
	});
	it("doesn't draw captions of different screens over each other", () => {
		const l = loaded();
		l.laptop.timeline!.captions = [{ text: "A", startMs: 4000, endMs: 5500 }];
		l.phone.timeline!.captions = [{ text: "B", startMs: 1000, endMs: 3000 }];
		const [a, b] = planStage(duo(undefined, 3500), l).marks.spans;
		expect([a.label, b.label]).toEqual(["A", "B"]);
		expect(a.y === b.y ? a.end : 0).toBeLessThanOrEqual(b.start);
	});
	it("explains wrong references", () => {
		const bad = (spec: StageSpec) => () => planStage(spec, loaded());
		expect(bad(duo([{ at: "nope" }]))).toThrow(/camera\[0\]\.at: no recorded action is labelled "nope"/);
		expect(bad(duo([{ at: 0, focus: "tv" }]))).toThrow(/unknown screen "tv"/);
		expect(bad(duo([{ at: 0, follow: true }]))).toThrow(/needs a screen/);
		expect(bad(duo(undefined, "phone:end"))).toThrow(/depends on itself/);
		const l = loaded();
		l.phone.timeline!.actions[0].label = "add task";
		expect(() => planStage(duo([{ at: "add task" }], 0), l)).toThrow(/exists on laptop and phone/);
	});
	it("warns when the camera magnifies the recording, and draws far screens smaller", () => {
		const small = { width: 640, height: 360 };
		const near = planStage({ screens: { a: { source: "a" } } }, { a: recording([], {}, small) });
		expect(near.warnings.join()).toMatch(/"a" is magnified/);
		expect(near.plan.screens[0].content).toEqual(small);
		const far = planStage({ size: small, screens: { a: { source: "a" } } }, { a: recording([]) });
		expect(far.warnings).toEqual([]);
		expect(far.plan.screens[0].content.width).toBeLessThan(1400);
	});
	it("puts voice cues and captions on the stage clock", () => {
		const l = loaded();
		l.phone.timeline!.captions = [{ text: "Hi", startMs: 1000, endMs: 2500 }];
		l.phone.timeline!.voiceCues = [
			{
				id: "cue-01",
				text: "Hi",
				startMs: 1000,
				endMs: 1600,
				durationMs: 600,
				audioFile: "voice/cue-01.wav",
				timings: [],
			},
		];
		const p = planStage({ ...duo(), captions: [{ text: "Extra", at: "laptop:add task", offset: 100 }] }, l);
		expect(p.voiceCues[0]).toMatchObject({
			startMs: 4200,
			endMs: 4800,
			audioFile: path.resolve("/r/voice/cue-01.wav"),
		});
		expect(p.marks.spans.map((s) => [s.label, s.start])).toEqual([
			["Extra", 3.1],
			["Hi", 4.2],
		]);
	});
	it("gives images a default length", () => {
		const image: LoadedScreen = { kind: "image", file: "/a.png", width: 1600, height: 1000, durationMs: 0 };
		expect(planStage({ screens: { a: { source: "a.png" } } }, { a: image }).durationMs).toBe(6600);
		expect(planStage({ screens: { a: { source: "a.png" } }, durationMs: 2000 }, { a: image }).durationMs).toBe(2000);
	});
	it("keeps rectangles in percent at their place on the recording", () => {
		const size = { width: 1920, height: 1080 };
		const secret = { x: 960, y: 540, width: 480, height: 108 }; // 50 %, 50 %, 25 %, 10 % of the recording
		const place = (look: Partial<LookOptions>, extra: Partial<Timeline> = {}, box = secret) => {
			const r = boxToStage(stageLayout(size, { ...DEFAULT_LOOK, ...look }), size, box);
			const rect = { x: r.x * 100, y: r.y * 100, width: r.w * 100, height: r.h * 100 };
			const at = { startMs: 1000, endMs: 2000 };
			const screen = recording([], {
				blurs: [{ ...at, rect, mode: "overlay" }],
				arrows: [{ ...at, rect, mode: "overlay", direction: "right" }],
				images: [{ ...at, ...rect, src: "data:image/png;base64,AA==" }],
				options: { look } as Timeline["options"],
				...extra,
			});
			const { plan, warnings } = planStage({ screens: { a: { source: "a" } } }, { a: screen });
			const places = (plan.screens[0].annotations as Record<string, Record<string, number>>[]).map(
				({ position, size }) => [position.x, position.y, size.width, size.height].map(Math.round),
			);
			return { places, warnings };
		};
		const looks: Partial<LookOptions>[] = [
			{},
			{ padding: 0 },
			{ aspectRatio: "9:16" },
			{ crop: { x: 0.4, y: 0.2, width: 0.5, height: 0.6 }, padding: 20 },
		];
		for (const look of looks) {
			const { places } = place(look);
			expect(places, JSON.stringify(look)).toEqual(Array.from({ length: 3 }, () => [50, 50, 25, 10]));
		}
		// A scenario made for the stage: percent of the recording, whatever the flat picture looks like.
		const onStage = planStage(
			{ screens: { a: { source: "a" } } },
			{
				a: recording([], {
					images: [{ startMs: 0, endMs: 1000, x: 68, y: 10, width: 26, height: 26, src: "data:image/png;base64,AA==" }],
					options: { look: {}, stage: true } as Timeline["options"],
				}),
			},
		).plan.screens[0].annotations[0];
		expect(onStage).toMatchObject({ position: { x: 68, y: 10 }, size: { width: 26, height: 26 } });
		// Over the edge: a blur is cut, the others move onto the screen.
		const edge = place({}, {}, { ...secret, x: 1824 });
		expect(edge.places).toEqual([
			[95, 50, 5, 10],
			[75, 50, 25, 10],
			[75, 50, 25, 10],
		]);
		expect(edge.warnings).toEqual([]);
		const zoom = { id: "z", startMs: 500, endMs: 3000, depth: 3 as const, focus: { cx: 0.5, cy: 0.5 } };
		expect(place({}, { zoomRegions: [zoom] }).warnings).toEqual([expect.stringContaining("during a zoom")]);
	});
});
