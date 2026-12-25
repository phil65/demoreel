import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.ts";
import { launchChromium } from "../src/env.ts";
import { buildProject } from "../src/project.ts";
import { dryRunScenario, recordScenario } from "../src/record.ts";
import { validateProject } from "../src/render.ts";

const hasChromium = await launchChromium()
	.then(async (b) => {
		await b.close();
		return true;
	})
	.catch(() => false);
const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;

describe("scenario validation and recording lifecycle", () => {
	it("rejects non-positive --speed in CLI and pacing.speed in scenarios (#18)", async () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "demoreel-speed-"));
		const prevCode = process.exitCode;
		try {
			const scen = path.join(tmp, "s.scenario.mjs");
			fs.writeFileSync(scen, `export default { name: "s", async run() {} };\n`);
			process.exitCode = undefined;
			await main(["run", scen, "--speed", "0", "--dry-run"]);
			expect(process.exitCode).toBe(2);

			process.exitCode = undefined;
			await main(["run", scen, "--speed", "-1", "--dry-run"]);
			expect(process.exitCode).toBe(2);

			await expect(dryRunScenario({ name: "s", pacing: { speed: 0 }, async run() {} })).rejects.toThrow(
				/pacing\.speed/i,
			);
			await expect(dryRunScenario({ name: "s", pacing: { speed: -2 }, async run() {} })).rejects.toThrow(
				/pacing\.speed/i,
			);
		} finally {
			process.exitCode = prevCode;
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("rejects unavailable /wallpapers/... values in dryRun, record, and validateProject (#22)", async () => {
		await expect(
			dryRunScenario({
				name: "wp",
				look: { wallpaper: "/wallpapers/wallpaper3.jpg" },
				async run() {},
			}),
		).rejects.toThrow(/wallpaper1\.jpg.*wallpaper5\.jpg.*wallpaper12\.jpg/);

		const badProj = buildProject({
			videoPath: "/tmp/in.mp4",
			zoomRegions: [],
			captions: [],
			look: { wallpaper: "/wallpapers/wallpaper3.jpg" },
		});
		const vBad = await validateProject(badProj);
		expect(vBad.valid).toBe(false);
		expect(vBad.errors?.[0]).toMatch(/wallpaper1\.jpg/);

		const okProj = buildProject({
			videoPath: "/tmp/in.mp4",
			zoomRegions: [],
			captions: [],
			look: { wallpaper: "/wallpapers/wallpaper5.jpg" },
		});
		const vOk = await validateProject(okProj);
		expect(vOk.valid).toBe(true);
	});

	it.skipIf(!hasChromium || !hasFfmpeg)(
		"removes <out>/.frames when a scenario throws during recording (#21)",
		async () => {
			const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "demoreel-frames-"));
			try {
				await expect(
					recordScenario(
						{
							name: "fail",
							viewport: { width: 320, height: 180 },
							async run(scene) {
								await scene.goto("data:text/html,<button>x</button>");
								await scene.pause(150);
								throw new Error("boom");
							},
						},
						{ outDir: tmp },
					),
				).rejects.toThrow("boom");
				expect(fs.existsSync(path.join(tmp, ".frames"))).toBe(false);
			} finally {
				fs.rmSync(tmp, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(!hasChromium)("does not double-apply cssZoom inside iframes (#24)", async () => {
		let outerBox = 0;
		let innerScaled = 0;
		const res = await dryRunScenario({
			name: "zoom-iframe",
			viewport: { width: 640, height: 360 },
			cssZoom: 1.5,
			async run(scene) {
				await scene.page.route("http://demo.test/**", (r) =>
					r.fulfill({
						contentType: "text/html",
						body:
							"<!doctype html><style>body{margin:0}div{width:100px;height:40px;background:red}</style><div></div>" +
							(r.request().url().endsWith("/in") ? "" : "<iframe src=/in style='border:0'></iframe>"),
					}),
				);
				await scene.goto("http://demo.test/");
				await scene.page.waitForTimeout(100);
				const inner = await scene.page
					.frameLocator("iframe")
					.locator("div")
					.evaluate((e) => e.getBoundingClientRect().width);
				const outer = await scene.page.evaluate(() => {
					const d = document.querySelector("div") as HTMLElement;
					const f = document.querySelector("iframe") as HTMLIFrameElement;
					return { box: d.getBoundingClientRect().width, iframeScale: f.getBoundingClientRect().width / f.offsetWidth };
				});
				outerBox = outer.box;
				innerScaled = inner * outer.iframeScale;
			},
		});
		expect(res.ok).toBe(true);
		expect(outerBox).toBeCloseTo(150, 0);
		expect(innerScaled).toBeCloseTo(150, 0);
	});
});
