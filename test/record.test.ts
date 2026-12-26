import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { Page } from "playwright";
import { describe, expect, it, vi } from "vitest";
import { main } from "../src/cli.ts";
import { launchChromium } from "../src/env.ts";
import { buildProject } from "../src/project.ts";
import { dryRunScenario, recordScenario } from "../src/record.ts";
import { ScreencastRecorder } from "../src/recorder.ts";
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

	it("rejects wallpapers demoreel cannot show before the run, if a flat render follows (#22)", async () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "demoreel-wallpaper-"));
		const prevCode = process.exitCode;
		const lines: string[] = [];
		const spy = vi.spyOn(console, "error").mockImplementation((m) => void lines.push(String(m)));
		const run = async (wallpaper: string, ...flags: string[]) => {
			const scen = path.join(tmp, "w.scenario.mjs");
			fs.writeFileSync(
				scen,
				`export default { name: "w", look: { wallpaper: "${wallpaper}" }, async run() { throw new Error("it ran"); } };\n`,
			);
			lines.length = 0;
			await main(["run", scen, "--dry-run", ...flags]).catch((e) => lines.push(String(e)));
			return lines.join("\n");
		};
		const bundled = /wallpaper1\.jpg.*wallpaper5\.jpg.*wallpaper12\.jpg/;
		try {
			for (const wallpaper of ["/wallpapers/wallpaper3.jpg", "wallpapers/wallpaper1.jpg"]) {
				const out = await run(wallpaper);
				expect(out).toMatch(bundled);
				expect(out).not.toContain("it ran");
			}
			if (!hasChromium) return;
			const recordOnly = await run("/wallpapers/wallpaper3.jpg", "--no-render");
			expect(recordOnly).toMatch(/warning: wallpaper/);
			expect(recordOnly).toContain("it ran");
			const stage = await run("/wallpapers/wallpaper3.jpg", "--stage");
			expect(stage).not.toMatch(bundled);
			expect(stage).toContain("it ran");
		} finally {
			spy.mockRestore();
			process.exitCode = prevCode;
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("validateProject: a wallpaper only the OpenScreen app has is valid, but not renderable (#22)", async () => {
		const validate = (wallpaper: string) =>
			validateProject(buildProject({ videoPath: "/tmp/in.mp4", zoomRegions: [], captions: [], look: { wallpaper } }));
		const appOnly = await validate("/wallpapers/wallpaper3.jpg");
		expect(appOnly.valid).toBe(true);
		expect(appOnly.renderErrors?.[0]).toMatch(/wallpaper1\.jpg/);
		expect((await validate("wallpapers/wallpaper1.jpg")).renderErrors).toHaveLength(1);
		expect((await validate("/wallpapers/wallpaper5.jpg")).renderErrors).toBeUndefined();
	});

	it("reports a frame that could not be written, even if the video would skip it", async () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "demoreel-write-"));
		try {
			let onFrame: (ev: unknown) => void = () => {};
			const session = {
				on: (_name: string, fn: typeof onFrame) => {
					onFrame = fn;
				},
				send: async () => {},
			};
			const frame = (data: string, ms: number) =>
				onFrame({
					data: Buffer.from(data).toString("base64"),
					sessionId: 1,
					metadata: { timestamp: 1000 + ms / 1000, deviceWidth: 2, deviceHeight: 2 },
				});
			const page = { context: () => ({ newCDPSession: async () => session }), evaluate: async () => frame("a", 0) };
			const rec = new ScreencastRecorder(page as unknown as Page, tmp, { maxWidth: 2, maxHeight: 2 });
			await rec.start();
			fs.mkdirSync(path.join(tmp, "f000001.jpg")); // in the way of the second frame
			frame("b", 1);
			frame("c", 2);
			await rec.stop();
			await expect(rec.encode(path.join(tmp, "out.mp4"))).rejects.toThrow(/f000001\.jpg/);
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it.skipIf(!hasChromium || !hasFfmpeg)("does not send a signal again that the application handles itself", () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "demoreel-signal-"));
		try {
			const script = path.join(tmp, "app.mjs");
			const record = pathToFileURL(path.resolve("src/record.ts")).href;
			fs.writeFileSync(
				script,
				`import fs from "node:fs";
import { recordScenario } from ${JSON.stringify(record)};
let signals = 0;
process.on("SIGTERM", () => signals++);
const outDir = ${JSON.stringify(path.join(tmp, "out"))};
await recordScenario({ name: "s", viewport: { width: 320, height: 180 }, async run(scene) {
	await scene.goto("data:text/html,<p>x</p>");
	process.kill(process.pid, "SIGTERM");
	await new Promise((r) => setTimeout(r, 500));
	throw new Error("stopped");
} }, { outDir }).catch((e) => console.log(e.message));
console.log("signals " + signals + " frames " + fs.existsSync(outDir + "/.frames"));
`,
			);
			const { stdout } = spawnSync(process.execPath, [script], { encoding: "utf8" });
			expect(stdout).toBe("stopped\nsignals 1 frames false\n");
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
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
