/**
 * Records a ~3 s 640x360 scenario against the bundled demo app and renders it with OpenScreen's
 * exporter (quality "source" => 640x360 output, 30 fps). Opt-in: DEMOREEL_INTEGRATION=1.
 * DEMOREEL_RENDER=0 skips the render step (e.g. on slow software-GL machines).
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { outputFiles, rezoom } from "../src/compose.ts";
import { loadScenario } from "../src/load.ts";
import { DEFAULT_LOOK } from "../src/project.ts";
import { defineScenario, dryRunScenario, recordScenario } from "../src/record.ts";
import { renderProject, validateProject } from "../src/render.ts";
import { probeDuration } from "../src/sheet.ts";
import { loadStage, renderStage } from "../src/stage.ts";

const enabled = process.env.DEMOREEL_INTEGRATION === "1";
const render = process.env.DEMOREEL_RENDER !== "0";

const file = path.join(import.meta.dirname, "fixtures/tiny.scenario.ts");

describe.skipIf(!enabled)("integration: record + render", () => {
	const out = fs.mkdtempSync(path.join(os.tmpdir(), "demoreel-it-"));

	it("records a scenario and writes project, timeline and marks", async () => {
		const scenario = await loadScenario(file);
		const rec = await recordScenario(scenario, { outDir: out, scenarioFile: file });
		expect(rec.result.frameSize).toEqual({ width: 640, height: 360 });
		expect(rec.result.durationMs).toBeGreaterThan(1500);
		expect(rec.result.actions.map((a) => a.kind)).toEqual(expect.arrayContaining(["type", "click", "highlight"]));
		expect(rec.timeline.zoomRegions.length).toBeGreaterThan(0);
		expect(rec.marks.points.some((p) => p.kind === "click")).toBe(true);
		expect(rec.marks.spans[0]).toMatchObject({ label: "Tiny demo", kind: "caption" });
		const v = await validateProject(rec.projectPath);
		expect(v.valid).toBe(true);
		expect(v.changedByNormalize).toEqual([]);
		const dur = await probeDuration(rec.result.videoPath);
		expect(dur).toBeGreaterThan(1.5);
	}, 120_000);

	it("rezooms from timeline.json without re-recording", () => {
		const res = rezoom(out, { zoom: { maxDepth: 1 }, trimIdle: true });
		expect(res.timeline.zoomRegions[0].depth).toBe(1);
		// the click with an explicit depth hint keeps it
		expect(res.timeline.zoomRegions.some((z) => z.depth === 3)).toBe(true);
		expect(res.timeline.options.zoom).toMatchObject({ maxDepth: 1 });
	});

	it.skipIf(!render)(
		"renders the project with OpenScreen's exporter",
		async () => {
			const projectPath = path.join(out, "tiny.openscreen");
			const r = await renderProject({ projectPath, quality: "source", frameRate: 30, log: () => {} });
			expect(r.width).toBe(640);
			expect(r.height).toBe(360);
			expect(fs.statSync(r.outputPath).size).toBeGreaterThan(10_000);
			const dur = await probeDuration(r.outputPath);
			expect(dur).toBeGreaterThan(1);

			// marks.json is in output coordinates: the "add task" target box must sit on the
			// (accent-coloured, #5b5bd6) button in the rendered, zoomed frame.
			const marks = JSON.parse(fs.readFileSync(path.join(out, "marks.json"), "utf8"));
			const target = marks.regions.find(
				(m: { kind: string; label: string }) => m.kind === "target" && m.label === "click add task",
			);
			expect(target).toBeTruthy();
			const t = (target.start + target.end) / 2;
			const frame = spawnSync("ffmpeg", [
				"-v",
				"error",
				"-ss",
				String(t),
				"-i",
				r.outputPath,
				"-frames:v",
				"1",
				"-f",
				"rawvideo",
				"-pix_fmt",
				"rgb24",
				"-",
			]);
			expect(frame.status).toBe(0);
			const px = (fx: number, fy: number) => {
				const i = (Math.round(fy * 360) * 640 + Math.round(fx * 640)) * 3;
				return [...frame.stdout.subarray(i, i + 3)];
			};
			const isAccent = ([r_, g, b]: number[]) =>
				Math.abs(r_ - 0x5b) < 40 && Math.abs(g - 0x5b) < 40 && Math.abs(b - 0xd6) < 40;
			for (const fx of [0.12, 0.88]) {
				expect(isAccent(px(target.x + target.w * fx, target.y + target.h * 0.5))).toBe(true);
			}
			// ... and just outside the box it is not the button any more
			expect(isAccent(px(target.x + target.w * 0.5, Math.max(0, target.y - target.h * 0.6)))).toBe(false);
			const click = marks.points.find((p: { kind: string }) => p.kind === "click");
			expect(click.x).toBeGreaterThan(target.x);
			expect(click.x).toBeLessThan(target.x + target.w);
			expect(click.y).toBeGreaterThan(target.y);
			expect(click.y).toBeLessThan(target.y + target.h);
		},
		600_000,
	);
});

describe.skipIf(!enabled || !render)("integration: colours", () => {
	it("keeps page colours through recording, OpenScreen and the MP4", async () => {
		const out = fs.mkdtempSync(path.join(os.tmpdir(), "demoreel-col-"));
		const viewport = { width: 640, height: 360 };
		const look = { ...DEFAULT_LOOK, padding: 0, borderRadius: 0, shadowIntensity: 0 };
		const scenario = defineScenario({
			name: "colours",
			viewport,
			look,
			cursor: { show: false },
			async run(scene) {
				// Left half: a light grey that clips to white when full-range video is read as limited range.
				await scene.goto(
					"data:text/html,<body style='margin:0;background:linear-gradient(90deg,%23f6f7fb 50%25,%235b5bd6 50%25)'>",
				);
				await scene.pause(600);
			},
		});
		const rec = await recordScenario(scenario, { outDir: out, scenarioFile: file });
		const r = await renderProject({ projectPath: rec.projectPath, quality: "source", frameRate: 30, log: () => {} });
		const frame = spawnSync("ffmpeg", [
			"-v",
			"error",
			"-ss",
			"0.3",
			"-i",
			r.outputPath,
			"-sws_flags",
			"accurate_rnd+full_chroma_int",
			"-frames:v",
			"1",
			"-f",
			"rawvideo",
			"-pix_fmt",
			"rgb24",
			"-",
		]);
		const px = (x: number, y: number) => [...frame.stdout.subarray((y * 640 + x) * 3, (y * 640 + x) * 3 + 3)];
		const near = (got: number[], want: number[], tolerance: number) =>
			got.forEach((v, i) => expect(Math.abs(v - want[i]), `${got} vs ${want}`).toBeLessThanOrEqual(tolerance));
		near(px(160, 180), [0xf6, 0xf7, 0xfb], 5);
		// H.264 encoders round saturated colours differently (the range bug shifts blue by 18).
		near(px(480, 180), [0x5b, 0x5b, 0xd6], 8);
	}, 600_000);
});

describe.skipIf(!enabled || !render)("integration: 3D stage", () => {
	it("films two recordings; marks.json matches the picture", async () => {
		const out = fs.mkdtempSync(path.join(os.tmpdir(), "demoreel-stage-"));
		const page = (bg: string) =>
			`data:text/html,<body style='margin:0;background:%23${bg}'><button id=b onclick='this.style.background="%2300aa44"' style='position:fixed;left:12%25;top:60%25;width:30%25;height:16%25;border:0;background:%235b5bd6'></button>`;
		const script = (name: string, width: number, height: number, bg: string) =>
			`export default { name: "${name}", viewport: { width: ${width}, height: ${height} }, pacing: { speed: 2 },
			async run(scene) { await scene.goto(${JSON.stringify(page(bg))}); await scene.pause(600); await scene.click("#b", { label: "go" }); await scene.pause(300); } };`;
		fs.writeFileSync(path.join(out, "wide.scenario.mjs"), script("wide", 640, 360, "f6f7fb"));
		fs.writeFileSync(path.join(out, "tall.scenario.mjs"), script("tall", 270, 480, "fff0d0"));
		const stage = {
			name: "duo",
			size: { width: 640, height: 360 },
			screens: {
				wide: { source: "wide.scenario.mjs" },
				tall: { source: "tall.scenario.mjs", startAt: "wide:go", cursor: false },
			},
		};
		const r = await renderStage(stage, { baseDir: out, outDir: path.join(out, "duo"), frameRate: 10, log: () => {} });
		expect(await probeDuration(r.outputPath)).toBeCloseTo(r.durationMs / 1000, 0);
		const shot = (t: number) => {
			const f = spawnSync("ffmpeg", [
				"-v",
				"error",
				"-ss",
				String(t),
				"-i",
				r.outputPath,
				"-frames:v",
				"1",
				"-f",
				"rawvideo",
				"-pix_fmt",
				"rgb24",
				"-",
			]);
			return (x: number, y: number) => {
				const i = (Math.round(y * 360) * 640 + Math.round(x * 640)) * 3;
				return [...f.stdout.subarray(i, i + 3)];
			};
		};
		const near = (got: number[], want: number[]) =>
			got.forEach((v, i) => expect(Math.abs(v - want[i]), `${got} vs ${want}`).toBeLessThanOrEqual(14));
		for (const id of ["wide", "tall"]) {
			const m = r.marks.regions.find((x) => x.label === `${id}: click go`) as {
				start: number;
				x: number;
				y: number;
				w: number;
				h: number;
			};
			// Right before the click the button is still blue, at the place marks.json says ...
			const before = shot(m.start);
			near(before(m.x + m.w * 0.8, m.y + m.h * 0.35), [0x5b, 0x5b, 0xd6]);
			// ... and the page around it has its own colour.
			near(before(m.x + m.w * 0.5, m.y - m.h * 0.5), id === "wide" ? [0xf6, 0xf7, 0xfb] : [0xff, 0xf0, 0xd0]);
			// Shortly after it has reacted.
			const after = shot(m.start + 0.4);
			const green = Array.from({ length: 64 * 36 }, (_, i) => after((i % 64) / 64, Math.floor(i / 64) / 36)).filter(
				([x, g, b]) => g > 120 && x < 60 && b < 110,
			);
			expect(green.length).toBeGreaterThan(5);
		}
		// The written stage.json renders again without recording.
		const again = await loadStage(path.join(out, "duo"));
		expect(again.spec.screens.wide.source).toBe("screens/wide");
		expect(outputFiles(path.join(out, "duo")).video).toBe(r.outputPath);
	}, 600_000);
});

describe.skipIf(!enabled)("integration: annotations + voice mux render", () => {
	function makeSineWav(durationSec = 0.6, sampleRate = 24000): Buffer {
		const numSamples = Math.round(durationSec * sampleRate);
		const dataSize = numSamples * 2;
		const buf = Buffer.alloc(44 + dataSize);
		buf.write("RIFF", 0);
		buf.writeUInt32LE(36 + dataSize, 4);
		buf.write("WAVE", 8);
		buf.write("fmt ", 12);
		buf.writeUInt32LE(16, 16);
		buf.writeUInt16LE(1, 20);
		buf.writeUInt16LE(1, 22);
		buf.writeUInt32LE(sampleRate, 24);
		buf.writeUInt32LE(sampleRate * 2, 28);
		buf.writeUInt16LE(2, 32);
		buf.writeUInt16LE(16, 34);
		buf.write("data", 36);
		buf.writeUInt32LE(dataSize, 40);
		for (let i = 0; i < numSamples; i++) {
			const sample = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 12000);
			buf.writeInt16LE(sample, 44 + i * 2);
		}
		return buf;
	}

	it.skipIf(!render)(
		"renders blur/redact, mosaic, arrow, image/watermark, animated caption, and muxes AAC voice + VTT",
		async () => {
			const out = fs.mkdtempSync(path.join(os.tmpdir(), "demoreel-ann-"));
			const tinyPng =
				"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
			const scenarioFile = path.join(import.meta.dirname, "fixtures/tiny.scenario.ts");
			const scenario = defineScenario({
				name: "annotations-smoke",
				serve: "../../examples/demo-app",
				viewport: { width: 640, height: 360 },
				look: {
					showBlur: true,
					captionAnimation: "fade",
					watermark: { src: tinyPng, position: "bottom-right", width: 8, height: 8 },
				},
				async run(scene, { baseUrl }) {
					await scene.goto(`${baseUrl}/`);
					await scene.redact("h1");
					await scene.blur({ x: 8, y: 12, width: 20, height: 10 }, { type: "mosaic", duration: 1000 });
					await scene.caption("Animated caption", { duration: 1200, animation: "rise" });
					await scene.arrow("#add", { direction: "down-left", duration: 1200 });
					await scene.image(tinyPng, { x: 75, y: 10, width: 12, height: 12, duration: 1200 });
					await scene.click("#add");
					await scene.pause(500);
				},
			});

			const rec = await recordScenario(scenario, { outDir: out, scenarioFile });
			expect(rec.marks.regions.map((r) => r.kind)).toEqual(expect.arrayContaining(["blur", "arrow", "image"]));
			const v = await validateProject(rec.projectPath);
			expect(v.valid).toBe(true);
			expect(v.changedByNormalize).toEqual([]);

			// Inject a synthetic voice cue + wav into timeline.json to verify real ffmpeg AAC mux + .vtt
			const voiceDir = path.join(out, "voice");
			fs.mkdirSync(voiceDir, { recursive: true });
			fs.writeFileSync(path.join(voiceDir, "cue-01.wav"), makeSineWav(0.6));
			const tl = JSON.parse(fs.readFileSync(rec.timelinePath, "utf8"));
			tl.voiceCues = [
				{
					id: "cue-01",
					text: "Synthetic voiceover check.",
					startMs: 200,
					endMs: 800,
					durationMs: 600,
					audioFile: "voice/cue-01.wav",
					timings: [
						{ text: "Synthetic", offsetMs: 0, durationMs: 200, estimated: false },
						{ text: "voiceover", offsetMs: 200, durationMs: 200, estimated: false },
						{ text: "check.", offsetMs: 400, durationMs: 200, estimated: false },
					],
				},
			];
			fs.writeFileSync(rec.timelinePath, JSON.stringify(tl, null, 1));

			const r = await renderProject({ projectPath: rec.projectPath, quality: "source", frameRate: 30, log: () => {} });
			expect(r.audioMuxed).toBe(true);
			expect(r.vttPath && fs.existsSync(r.vttPath)).toBe(true);
			expect(fs.readFileSync(r.vttPath!, "utf8")).toContain("Synthetic voiceover check.");

			const probe = spawnSync(
				"ffprobe",
				["-v", "error", "-show_entries", "stream=codec_type,codec_name", "-of", "json", r.outputPath],
				{ encoding: "utf8" },
			);
			expect(probe.status).toBe(0);
			const streams = JSON.parse(probe.stdout).streams as Array<{ codec_type: string; codec_name: string }>;
			expect(streams.some((s) => s.codec_type === "video")).toBe(true);
			expect(streams.some((s) => s.codec_type === "audio" && s.codec_name === "aac")).toBe(true);
		},
		600_000,
	);
});

describe.skipIf(!enabled)("integration: dry run", () => {
	it("dry-runs examples/local-demo.ts quickly and exposes the page in atEnd", async () => {
		const file = path.join(import.meta.dirname, "..", "examples", "local-demo.ts");
		const scenario = await loadScenario(file);
		let snapshot = "";
		const res = await dryRunScenario(scenario, {
			scenarioFile: file,
			atEnd: async (page) => {
				snapshot = await page.locator("body").ariaSnapshot();
			},
		});
		expect(res.ok).toBe(true);
		expect(res.actions.length).toBeGreaterThan(0);
		expect(res.actions.map((a) => a.kind)).toEqual(expect.arrayContaining(["type", "click"]));
		expect(snapshot).toContain("Ship the demo video");
	}, 30_000);

	it("reports the failing action and still invokes atEnd", async () => {
		const scenarioFile = path.join(import.meta.dirname, "..", "examples", "local-demo.ts");
		const scenario = defineScenario({
			name: "failing-dry-run",
			serve: "./demo-app",
			async run(scene, { baseUrl }) {
				await scene.goto(`${baseUrl}/`);
				await scene.click("#add");
				await scene.click("#does-not-exist-anywhere");
			},
		});
		let sawSnapshot = false;
		let failure = "";
		const res = await dryRunScenario(scenario, {
			scenarioFile,
			onFailure: (err) => {
				failure = err.message;
			},
			atEnd: async (page) => {
				const snap = await page.locator("body").ariaSnapshot();
				sawSnapshot = snap.length > 0;
			},
		});
		expect(res.ok).toBe(false);
		expect(res.error?.actionIndex).toBe(res.actions.length);
		expect(failure).toContain("#does-not-exist-anywhere");
		expect(sawSnapshot).toBe(true);
	}, 30_000);
});

describe.skipIf(!enabled)("integration: MCP server over stdio", () => {
	it("serves demoreel tools over stdio and executes dry_run_scenario", async () => {
		const { Client } = await import("@modelcontextprotocol/client");
		const { StdioClientTransport } = await import("@modelcontextprotocol/client/stdio");
		const cliPath = path.join(import.meta.dirname, "..", "dist", "cli.js");
		const scenarioPath = path.join(import.meta.dirname, "..", "examples", "local-demo.ts");
		const transport = new StdioClientTransport({ command: process.execPath, args: [cliPath, "mcp"] });
		const client = new Client({ name: "demoreel-e2e", version: "1.0.0" });
		await client.connect(transport);
		try {
			const { tools } = await client.listTools();
			expect(tools.map((t) => t.name)).toContain("run_scenario");
			const res = await client.callTool({ name: "dry_run_scenario", arguments: { scenarioPath } });
			expect(res.isError).not.toBe(true);
			const text = (res.content as Array<{ type: string; text?: string }>).find((c) => c.type === "text")?.text ?? "";
			expect(text).toContain('dry-run "local-demo"');
		} finally {
			await client.close();
		}
	}, 30_000);
});
