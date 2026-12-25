import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { launchChromium } from "../src/env.ts";
import { dryRunScenario, recordScenario } from "../src/record.ts";

const hasChromium = await launchChromium()
	.then(async (b) => {
		await b.close();
		return true;
	})
	.catch(() => false);
const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;

describe.skipIf(!hasChromium)("Scene overlays, redaction, highlight tracking and arrow timing", () => {
	it("scene.highlight() follows the target element when the page scrolls (#23)", async () => {
		const url = `data:text/html,${encodeURIComponent(
			`<!doctype html><body style="margin:0;height:2000px"><button id=t style="position:absolute;left:300px;top:220px">Target</button>`,
		)}`;
		let before: { target: number; outline: number } = { target: 0, outline: 0 };
		let after: { target: number; outline: number } = { target: 0, outline: 0 };
		const res = await dryRunScenario({
			name: "hl-scroll",
			viewport: { width: 640, height: 360 },
			async run(scene) {
				const tops = () =>
					scene.page.evaluate(() => ({
						target: document.getElementById("t")!.getBoundingClientRect().top,
						outline: document.querySelector("[data-demoreel-highlight]")!.getBoundingClientRect().top,
					}));
				await scene.goto(url);
				await scene.highlight("#t", { duration: 4000 });
				await scene.page.waitForTimeout(80);
				before = await tops();
				await scene.scroll({ by: 120 });
				await scene.page.waitForTimeout(80);
				after = await tops();
			},
		});
		expect(res.ok).toBe(true);
		expect(Math.abs(before.target - before.outline - 6)).toBeLessThanOrEqual(2);
		expect(after.target).toBeCloseTo(before.target - 120, 0);
		expect(Math.abs(after.target - after.outline - 6)).toBeLessThanOrEqual(2);
	});

	it.skipIf(!hasFfmpeg)(
		"scene.arrow() on an off-screen target starts after scrolling into view (#14) and tracks in DOM (#7)",
		async () => {
			const url = `data:text/html,${encodeURIComponent(
				`<!doctype html><body style="margin:0;height:4000px"><button id=t style="position:absolute;left:300px;top:2500px">Target</button>`,
			)}`;
			const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "demoreel-arrow-"));
			try {
				let arrowPresentInDom = false;
				const rec = await recordScenario(
					{
						name: "arrow-timing",
						viewport: { width: 640, height: 360 },
						async run(scene) {
							await scene.goto(url);
							await scene.arrow("#t", { duration: 1500 });
							await scene.page.waitForTimeout(60);
							arrowPresentInDom = await scene.page.evaluate(() =>
								Boolean(document.querySelector("[data-demoreel-arrow]")),
							);
							await scene.pause(400);
						},
					},
					{ outDir: tmp },
				);
				const arrow = rec.timeline.arrows![0];
				const scroll = rec.timeline.actions.find((a) => a.kind === "scroll")!;
				expect(arrow).toBeTruthy();
				expect(scroll).toBeTruthy();
				// Arrow must start at or after scroll finishes, not before
				expect(arrow.startMs).toBeGreaterThanOrEqual(scroll.endMs - 20);
				// Element-targeted arrow is rendered in the DOM (follows scroll & zoom), not a static OpenScreen overlay
				expect(arrowPresentInDom).toBe(true);
				expect(rec.project.editor.annotationRegions.filter((a) => a.type === "figure")).toHaveLength(0);
			} finally {
				fs.rmSync(tmp, { recursive: true, force: true });
			}
		},
		20_000,
	);

	it.skipIf(!hasFfmpeg)(
		"scene.redact(target, { type: 'mosaic' }) hides element in the DOM so it tracks scroll and zoom (#7)",
		async () => {
			const url = `data:text/html,${encodeURIComponent(
				`<!doctype html><body style="margin:0;height:1600px;font:28px monospace"><span id=api-key>sk-SECRET-1234</span><button id=save style="position:absolute;left:30px;top:180px">Save</button>`,
			)}`;
			const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "demoreel-mosaic-"));
			try {
				let computedFilter = "";
				const rec = await recordScenario(
					{
						name: "mosaic-dom",
						viewport: { width: 640, height: 360 },
						async run(scene) {
							await scene.goto(url);
							await scene.redact("#api-key", { type: "mosaic" });
							computedFilter = await scene.page.locator("#api-key").evaluate((e) => getComputedStyle(e).filter);
							await scene.click("#save");
						},
					},
					{ outDir: tmp },
				);
				// Applied in DOM via SVG pixelate filter, not a fixed OpenScreen overlay box
				expect(computedFilter).toMatch(/url\(/);
				expect(rec.project.editor.annotationRegions.filter((a) => a.type === "blur")).toHaveLength(0);
				expect(rec.marks.regions.some((r) => r.kind === "blur")).toBe(true);
			} finally {
				fs.rmSync(tmp, { recursive: true, force: true });
			}
		},
		20_000,
	);

	it.skipIf(!hasFfmpeg)(
		"scene.redact() persists across navigations for CSS selectors and ends blur marks on navigation for non-CSS locators (#8)",
		async () => {
			const srv = http.createServer((q, r) =>
				r.writeHead(200, { "content-type": "text/html" }).end(`<p>${q.url}</p><span id=api-key>sk-SECRET-1234</span>`),
			);
			await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
			const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
			const tmp1 = fs.mkdtempSync(path.join(os.tmpdir(), "demoreel-redact-css-"));
			const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), "demoreel-redact-loc-"));
			try {
				// 1) CSS selector: redaction persists across navigation
				let cssPage2Filter = "";
				await recordScenario(
					{
						name: "redact-css",
						viewport: { width: 640, height: 360 },
						async run(scene) {
							await scene.goto(`${base}/1`);
							await scene.redact("#api-key");
							await scene.goto(`${base}/2`);
							cssPage2Filter = await scene.page.locator("#api-key").evaluate((e) => getComputedStyle(e).filter);
						},
					},
					{ outDir: tmp1 },
				);
				expect(cssPage2Filter).toMatch(/blur\(/);

				// 2) Non-CSS target (text spec): blur mark must end at navigation instead of lasting until video end
				let navMs = 0;
				const rec2 = await recordScenario(
					{
						name: "redact-loc",
						viewport: { width: 640, height: 360 },
						async run(scene) {
							await scene.goto(`${base}/1`);
							await scene.redact({ text: "sk-SECRET-1234" });
							await scene.pause(300);
							navMs = scene.now();
							await scene.goto(`${base}/2`);
							await scene.pause(800);
						},
					},
					{ outDir: tmp2 },
				);
				const blurMark = rec2.marks.regions.find((r) => r.kind === "blur")!;
				expect(blurMark).toBeTruthy();
				expect(blurMark.end * 1000).toBeLessThan(rec2.timeline.outputDurationMs - 400);
				expect(blurMark.end * 1000).toBeLessThanOrEqual(navMs + 500);
			} finally {
				await new Promise<void>((r) => srv.close(() => r()));
				fs.rmSync(tmp1, { recursive: true, force: true });
				fs.rmSync(tmp2, { recursive: true, force: true });
			}
		},
		25_000,
	);
});
