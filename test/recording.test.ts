import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { rezoom } from "../src/compose.ts";
import { launchChromium } from "../src/env.ts";
import { dryRunScenario, recordScenario } from "../src/record.ts";
import type { Scene } from "../src/scene.ts";

const hasChromium = await launchChromium()
	.then(async (b) => {
		await b.close();
		return true;
	})
	.catch(() => false);
const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;

const html = (body: string) => `data:text/html,${encodeURIComponent(`<!doctype html><body style="margin:0">${body}`)}`;

describe("scenario names", () => {
	it("have to be plain file names, checked before anything is recorded", async () => {
		for (const name of ["checkout/pro", "..\\up", "."]) {
			const scenario = { name, run: async () => {} };
			await expect(recordScenario(scenario), name).rejects.toThrow("plain file name");
			await expect(dryRunScenario(scenario), name).rejects.toThrow("plain file name");
		}
	});
});

describe.skipIf(!hasChromium || !hasFfmpeg)("recordScenario", () => {
	let tmp = "";
	beforeAll(() => {
		tmp = fs.mkdtempSync(path.join(os.tmpdir(), "demoreel-recording-"));
	});
	afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

	const record = (name: string, body: string, run: (scene: Scene) => Promise<unknown> = async () => {}) =>
		recordScenario(
			{
				name,
				viewport: { width: 1280, height: 720 },
				async run(scene) {
					await scene.goto(html(body));
					await run(scene);
				},
			},
			{ outDir: path.join(tmp, name) },
		);

	it("reports why ffmpeg or a frame could not be written", async () => {
		// Frames larger than a pipe's buffer: writing them fails when ffmpeg is gone.
		const noise = `<canvas id=c width=1280 height=720></canvas><script>const x=c.getContext("2d"),d=x.createImageData(1280,720);let s=1;for(let i=0;i<d.data.length;i++){s=(s*1103515245+12345)&0x7fffffff;d.data[i]=i%4==3?255:s>>16}x.putImageData(d,0,0)</script>`;
		fs.mkdirSync(path.join(tmp, "no-output", "recording.mp4"), { recursive: true });
		await expect(record("no-output", noise)).rejects.toThrow(/ffmpeg exited[\s\S]*recording\.mp4/);

		const lost = record("no-frames", "", async (scene) => {
			fs.rmSync(path.join(tmp, "no-frames", ".frames"), { recursive: true });
			await scene.page.evaluate(() => {
				document.body.style.background = "red";
			});
			await scene.pause(300);
		});
		await expect(lost).rejects.toThrow(/ENOENT/);
	}, 30_000);

	it("goes on until an arrow, image or zoom of the last line is over", async () => {
		const button = `<button id=b style="position:absolute;left:600px;top:300px">Go</button>`;
		const last: Record<string, (scene: Scene) => Promise<unknown>> = {
			arrow: (scene) => scene.arrow("#b", { duration: 1800 }),
			image: (scene) => scene.image("data:image/svg+xml,<svg/>", { duration: 1800 }),
			zoom: (scene) => scene.zoom("#b", { duration: 1800 }),
		};
		for (const [kind, run] of Object.entries(last)) {
			const { result } = await record(kind, button, run);
			const action = result.actions.find((a) => a.kind === kind)!;
			expect(action.endMs - action.startMs, kind).toBeCloseTo(1800);
			expect(result.durationMs, kind).toBeGreaterThan(action.endMs);
		}
		const fast = await record("fast", button, async (scene) => {
			scene.pacing.speed = 3;
			await scene.arrow("#b", { duration: 9000 });
		});
		const arrow = fast.result.actions.find((a) => a.kind === "arrow")!;
		expect(arrow.endMs - arrow.startMs).toBeCloseTo(3000);
		expect(fast.result.durationMs).toBeGreaterThan(arrow.endMs);
		expect(fast.result.durationMs).toBeLessThan(arrow.endMs + 1500);
	}, 60_000);

	it("notes in timeline.json that the scenario has a stage, also after a rezoom", async () => {
		const outDir = path.join(tmp, "staged");
		const { timeline } = await recordScenario(
			{ name: "staged", viewport: { width: 320, height: 180 }, stage: true, run: (scene) => scene.goto(html("")) },
			{ outDir },
		);
		expect(timeline.options.stage).toBe(true);
		expect(rezoom(outDir).timeline.options.stage).toBe(true);
	});
});
