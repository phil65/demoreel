import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type ComposeInput, compose, rezoom } from "../src/compose.ts";
import { launchChromium } from "../src/env.ts";
import type { OpenScreenProject } from "../src/project.ts";
import { type CursorStyle, projectVideoPath, renderProject, type RenderOptions } from "../src/render.ts";

const hasChromium = await launchChromium()
	.then(async (b) => {
		await b.close();
		return true;
	})
	.catch(() => false);
const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;

const viewport = { width: 320, height: 180 };
const ffmpeg = (...args: string[]) => {
	const r = spawnSync("ffmpeg", ["-y", "-v", "error", ...args], { maxBuffer: 1e8 });
	expect(r.stderr.toString()).toBe("");
	return r.stdout;
};

/** An output directory as `demoreel run` leaves it, with a synthetic recording. */
function outputDir(dir: string, over: Partial<ComposeInput> = {}) {
	fs.mkdirSync(path.join(dir, "voice"), { recursive: true });
	const videoPath = path.join(dir, "recording.mp4");
	const durationMs = over.durationMs ?? 1000;
	ffmpeg("-f", "lavfi", "-i", `color=0x336699:s=320x180:r=30:d=${durationMs / 1000}`, "-pix_fmt", "yuv420p", videoPath);
	return compose({
		name: "demo",
		outDir: dir,
		videoPath,
		durationMs,
		frameCount: 1,
		viewport,
		frameSize: viewport,
		actions: [],
		captions: [],
		samples: [],
		frameTimes: [],
		timings: {},
		look: { padding: 0, borderRadius: 0, shadowIntensity: 0 },
		...over,
	});
}

function editProject(projectPath: string, edit: (project: OpenScreenProject) => void) {
	const project = JSON.parse(fs.readFileSync(projectPath, "utf8"));
	edit(project);
	fs.writeFileSync(projectPath, JSON.stringify(project));
}

const render = (projectPath: string, opts: Partial<RenderOptions> = {}) =>
	renderProject({ projectPath, quality: "source", frameRate: 20, log: () => {}, ...opts });

/** Level of every 50 ms of the audio track, after an ffmpeg filter. */
function levels(video: string, filter: string) {
	const pcm = ffmpeg("-i", video, "-af", filter, "-ac", "1", "-ar", "8000", "-f", "s16le", "-");
	return Array.from({ length: Math.floor(pcm.length / 800) }, (_, i) => {
		let sum = 0;
		for (let j = 0; j < 400; j++) sum += pcm.readInt16LE(i * 800 + j * 2) ** 2;
		return Math.sqrt(sum / 400);
	});
}

describe.skipIf(!hasFfmpeg)("a copied or moved output directory", () => {
	it("uses its own recording, for `render` and after `rezoom`", () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "demoreel-copy-"));
		const read = (file: string) => JSON.parse(fs.readFileSync(file, "utf8"));
		const videoOf = (file: string) => path.relative(tmp, projectVideoPath(read(file), file));
		try {
			const { projectPath } = outputDir(path.join(tmp, "one"));
			fs.cpSync(path.join(tmp, "one"), path.join(tmp, "copy"), { recursive: true });
			const copy = path.join(tmp, "copy", "demo.openscreen");
			expect(videoOf(projectPath)).toBe(path.join("one", "recording.mp4"));
			expect(videoOf(copy)).toBe(path.join("copy", "recording.mp4"));

			editProject(copy, (project) => {
				project.editor.wallpaper = "#112233";
			});
			const { project } = rezoom(path.join(tmp, "copy"));
			expect(project.media.screenVideoPath).toBe(path.join(tmp, "copy", "recording.mp4"));
			expect(project.videoPath).toBe(project.media.screenVideoPath);
			expect(project.editor.wallpaper).toBe("#112233");

			// A project that was saved somewhere else keeps the recording it names.
			const elsewhere = path.join(tmp, "elsewhere.openscreen");
			fs.copyFileSync(projectPath, elsewhere);
			fs.copyFileSync(path.join(tmp, "one", "recording.mp4"), path.join(tmp, "recording.mp4"));
			expect(videoOf(elsewhere)).toBe(path.join("one", "recording.mp4"));
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});
});

describe.skipIf(!hasChromium || !hasFfmpeg)("renderProject on a project that was edited in OpenScreen", () => {
	let tmp = "";
	beforeAll(() => {
		tmp = fs.mkdtempSync(path.join(os.tmpdir(), "demoreel-render-"));
	});
	afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

	it("voice, subtitles, music and ducking follow the cuts of the project", async () => {
		const dir = path.join(tmp, "cuts");
		const cue = (id: string, startMs: number) => ({
			id,
			text: `Sentence ${id}`,
			startMs,
			endMs: startMs + 500,
			durationMs: 500,
			audioFile: `voice/${id}.wav`,
			timings: [],
		});
		const cues = [cue("lost", 800), cue("one", 2500), cue("two", 5000)];
		const music = path.join(dir, "bed.wav");
		const { projectPath } = outputDir(dir, {
			durationMs: 6000,
			voiceCues: cues,
			music: { src: music, volume: 0.5, duck: 0.1, fadeInMs: 0, fadeOutMs: 0 },
		});
		for (const c of cues)
			ffmpeg("-f", "lavfi", "-i", "sine=f=2000:d=0.5:r=48000", path.join(dir, "voice", `${c.id}.wav`));
		ffmpeg("-f", "lavfi", "-i", "sine=f=100:d=2:r=48000", music);
		editProject(projectPath, ({ editor }) => {
			editor.trimRegions = [{ id: "trim-1", startMs: 500, endMs: 2000 }];
			editor.speedRegions = [{ id: "speed-1", startMs: 3500, endMs: 4500, speed: 2 }];
		});

		// 6 s - 1.5 s cut - 0.5 s saved by the double speed.
		const r = await render(projectPath);
		const voice = levels(r.outputPath, "highpass=f=1000,highpass=f=1000").map((v) => v > 200);
		expect(Math.abs(voice.length * 0.05 - 4)).toBeLessThanOrEqual(0.1);
		const speaks = (at: number) => voice[Math.round(at / 0.05)];
		expect([0.9, 1.1, 1.4, 1.65, 2.9, 3.1, 3.4, 3.65].map(speaks)).toEqual([
			...[false, true, true, false],
			...[false, true, true, false],
		]);
		expect(voice.filter(Boolean).length).toBeLessThanOrEqual(22);
		const bed = levels(r.outputPath, "lowpass=f=300,lowpass=f=300");
		expect(bed[Math.round(1.25 / 0.05)]).toBeLessThan(bed[Math.round(2.25 / 0.05)]! * 0.3);
		const vtt = fs.readFileSync(r.vttPath!, "utf8");
		expect(vtt.match(/^[\d:.]+ -->/gm)).toEqual(["00:00:01.000 -->", "00:00:03.000 -->"]);
		expect(vtt).not.toContain("lost");
		expect(r.warnings).toEqual([expect.stringContaining("marks.json")]);
	}, 60_000);

	it("draws the cursor of the scenario, also when only the project is given", async () => {
		const samples = [0, 900].map((timeMs) => ({ timeMs, cx: 0.5, cy: 0.5, interactionType: "move" as const }));
		const size = async (cursor: CursorStyle | undefined, opts?: CursorStyle) => {
			const { projectPath } = outputDir(path.join(tmp, "cursor"), { cursor, samples });
			const r = await render(projectPath, { cursor: opts });
			const gray = ffmpeg(
				"-ss",
				"0.5",
				"-i",
				r.outputPath,
				"-frames:v",
				"1",
				"-pix_fmt",
				"gray",
				"-f",
				"rawvideo",
				"-",
			);
			return gray.filter((v) => Math.abs(v - gray[0]!) > 40).length;
		};
		const normal = await size(undefined);
		expect(normal).toBeGreaterThan(0);
		expect(await size({ size: 8 })).toBeGreaterThan(normal * 3);
		expect(await size({ size: 8 }, { size: 3 })).toBe(normal);
		expect(await size({ show: false })).toBe(0);
	}, 60_000);
});
