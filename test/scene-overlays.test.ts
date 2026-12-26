import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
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

describe.skipIf(!hasChromium)("Scene overlays, redaction, highlight tracking and arrow timing", () => {
	it.skipIf(!hasFfmpeg)(
		"scene.highlight() follows the target element when the page scrolls (#23)",
		async () => {
			const url = `data:text/html,${encodeURIComponent(
				`<!doctype html><body style="margin:0;height:2000px"><button id=t style="position:absolute;left:300px;top:220px">Target</button>`,
			)}`;
			let before: { target: number; outline: number } = { target: 0, outline: 0 };
			let after: { target: number; outline: number } = { target: 0, outline: 0 };
			// Recorded, not a dry run: there the highlight is gone after 260 ms, too short on a busy machine.
			const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "demoreel-highlight-"));
			await recordScenario(
				{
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
				},
				{ outDir },
			);
			fs.rmSync(outDir, { recursive: true, force: true });
			expect(Math.abs(before.target - before.outline - 6)).toBeLessThanOrEqual(2);
			expect(after.target).toBeCloseTo(before.target - 120, 0);
			expect(Math.abs(after.target - after.outline - 6)).toBeLessThanOrEqual(2);
		},
		20_000,
	);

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

	it("redactions hold with a strict CSP, in a shadow root and while the next page is still loading", async () => {
		const key = "<span id=api-key>sk-SECRET-1234</span>";
		const probe =
			"<script>window.seen=[];(function f(){const e=document.getElementById('api-key');if(e)seen.push(getComputedStyle(e).filter);if(document.readyState!=='complete')requestAnimationFrame(f)})()</script>";
		const srv = http.createServer((q, r) => {
			if (q.url === "/slow.js") return setTimeout(() => r.end(""), 400);
			const csp = q.url === "/csp" ? { "content-security-policy": "style-src 'self'" } : {};
			r.writeHead(200, { "content-type": "text/html", ...csp }).end(
				q.url === "/shadow"
					? `<!doctype html><x-key></x-key><script>customElements.define("x-key",class extends HTMLElement{connectedCallback(){this.attachShadow({mode:"open"}).innerHTML="${key}"}})</script>`
					: `<!doctype html>${q.url === "/slow" ? probe : ""}${key}${q.url === "/slow" ? "<script src=/slow.js></script>" : ""}`,
			);
		});
		await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
		const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
		const run = async (redact: string[] | undefined, fn: (scene: Scene) => Promise<unknown>) => {
			const res = await dryRunScenario({
				name: "r",
				viewport: { width: 640, height: 360 },
				redact,
				run: async (s) => void (await fn(s)),
			});
			expect(res.error).toBeUndefined();
		};
		const filter = (s: Scene) => s.page.locator("#api-key").evaluate((e) => getComputedStyle(e).filter);
		const seen = (s: Scene) => s.page.evaluate(() => (window as unknown as { seen: string[] }).seen);
		try {
			for (const type of ["blur", "mosaic"] as const) {
				const want = type === "blur" ? /^blur\(/ : /^url\(/;
				await run(undefined, async (s) => {
					for (const page of ["/shadow", "/csp"]) {
						await s.goto(base + page);
						await s.redact("#api-key", { type });
						expect(await filter(s), `${type} on ${page}`).toMatch(want);
					}
					await s.goto(`${base}/slow`);
					const states = [...new Set(await seen(s))];
					expect(states.length).toBeGreaterThan(0);
					for (const state of states) expect(state, `${type}, next page`).not.toBe("none");
				});
			}
			await run(["#api-key"], async (s) => {
				await s.goto(`${base}/csp`);
				expect(await filter(s)).toMatch(/^blur/);
				await s.goto(`${base}/slow`);
				expect(new Set(await seen(s))).toEqual(new Set(["blur(9px)"]));
			});
		} finally {
			srv.closeAllConnections();
			srv.close();
		}
	}, 30_000);

	it.skipIf(!hasFfmpeg)(
		"redacted text cannot be read in the recording: streamed pages, inline filters",
		async () => {
			const key = (style: string) =>
				`<body style="margin:0;background:#fff"><span id=api-key style="font:bold 40px/60px monospace;${style}">sk-SECRET-1234</span>`;
			const inline: Record<string, string> = {
				"/plain": "",
				"/none": "filter:none",
				"/important": "filter:none !important",
				"/variable": "--f:none;filter:var(--f)",
				"/own": "filter:brightness(0.9)",
			};
			const srv = http.createServer((q, r) => {
				if (q.url === "/slow.js") return setTimeout(() => r.end(""), 500);
				r.writeHead(200, { "content-type": "text/html" });
				if (q.url === "/start") return r.end(`<!doctype html>${key("color:#fff")}`);
				if (q.url === "/shadow")
					return r.end(
						`<!doctype html><x-key></x-key><script>document.querySelector("x-key").attachShadow({mode:"open"}).innerHTML=${JSON.stringify(key(inline["/none"]))}</script>`,
					);
				if (q.url !== "/stream" && q.url !== "/stream-important") return r.end(`<!doctype html>${key(inline[q.url!])}`);
				// The doctype alone first, and a page that is drawn long before it is complete.
				r.write("<!doctype html>");
				const style = q.url === "/stream" ? "" : inline["/important"];
				setTimeout(() => r.end(`<html>${key(style)}<script src=/slow.js></script>`), 200);
			});
			await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
			const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
			const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "demoreel-readable-"));
			/** The darkest pixel of the text's place in each frame between two times: black letters are readable, a blur is grey. */
			const record = async (redact: string[] | undefined, run: (s: Scene, span: Span) => Promise<unknown>) => {
				const spans: [string, number, number][] = [];
				const rec = await recordScenario(
					{
						name: "readable",
						viewport: { width: 640, height: 360 },
						redact,
						cursor: { show: false },
						run: async (s) =>
							void (await run(s, async (name, fn) => {
								const from = s.now();
								await fn();
								spans.push([name, from, s.now()]);
							})),
					},
					{ outDir: tmp },
				);
				const { stdout } = spawnSync(
					"ffmpeg",
					["-v", "error", "-i", rec.result.videoPath, "-vf", "crop=320:60:0:0,format=gray", "-f", "rawvideo", "-"],
					{ maxBuffer: 1 << 30 },
				);
				const size = 320 * 60;
				const darkest = Array.from({ length: stdout.length / size }, (_, i) =>
					stdout.subarray(i * size, (i + 1) * size).reduce((a, b) => Math.min(a, b)),
				);
				return Object.fromEntries(
					spans.map(([name, a, b]) => [
						name,
						Math.min(...darkest.slice(Math.ceil((a * 30) / 1000), Math.floor((b * 30) / 1000))),
					]),
				);
			};
			type Span = (name: string, fn: () => Promise<unknown>) => Promise<void>;
			try {
				const found: Record<string, number> = {};
				for (const type of ["blur", "mosaic"] as const) {
					const of = await record(undefined, async (s, span) => {
						await s.goto(`${base}/plain`);
						await s.pause(200);
						await span("control", () => s.pause(200));
						for (const page of ["/shadow", ...Object.keys(inline)]) {
							await s.goto(base + page);
							// By text: no rule, only the element's own style.
							await s.redact({ text: "sk-SECRET-1234" }, { type });
							await s.pause(200);
							await span(page, () => s.pause(200));
						}
						await s.goto(`${base}/start`);
						await s.redact("#api-key", { type });
						await s.pause(200);
						for (const page of ["/stream", "/stream-important"])
							await span(`next ${page}`, async () => {
								await s.goto(base + page);
								await s.pause(200);
							});
					});
					expect(of.control, "readable without a redaction").toBeLessThan(40);
					delete of.control;
					for (const [name, v] of Object.entries(of)) found[`${type} ${name}`] = v;
				}
				const always = await record(["#api-key"], async (s, span) => {
					await s.goto(`${base}/start`);
					for (const page of ["/stream", "/stream-important"])
						await span(page, async () => {
							await s.goto(base + page);
							await s.pause(200);
						});
				});
				for (const [name, v] of Object.entries(always)) found[`scenario.redact ${name}`] = v;
				expect(Object.entries(found).filter(([, v]) => v < 80)).toEqual([]);
			} finally {
				srv.closeAllConnections();
				srv.close();
				fs.rmSync(tmp, { recursive: true, force: true });
			}
		},
		90_000,
	);

	it.skipIf(!hasFfmpeg)(
		"an arrow stays in the picture at the edge of the window, at the place marks.json says",
		async () => {
			const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "demoreel-arrow-edge-"));
			try {
				for (const place of ["left:0;top:0", "left:300px;top:160px", "right:0;bottom:0"]) {
					let page: number[] = [];
					const rec = await recordScenario(
						{
							name: "arrow-edge",
							viewport: { width: 640, height: 360 },
							look: { padding: 0 },
							zoom: { auto: false },
							async run(scene) {
								await scene.goto(
									`data:text/html,<button id=t style="position:absolute;${place};width:80px;height:40px">x</button>`,
								);
								await scene.arrow("#t", { duration: 1200 });
								page = await scene.page.evaluate(() => {
									const r = document.querySelector("[data-demoreel-arrow]")!.getBoundingClientRect();
									return [r.x / innerWidth, r.y / innerHeight, r.width / innerWidth, r.height / innerHeight];
								});
							},
						},
						{ outDir: tmp },
					);
					const m = rec.marks.regions.find((r) => r.kind === "arrow")!;
					for (const [i, v] of [m.x, m.y, m.w, m.h].entries()) expect(v, place).toBeCloseTo(page[i], 2);
					expect(Math.min(...page)).toBeGreaterThanOrEqual(0);
					expect(page[0] + page[2]).toBeLessThanOrEqual(1.001);
					expect(page[1] + page[3]).toBeLessThanOrEqual(1.001);
				}
			} finally {
				fs.rmSync(tmp, { recursive: true, force: true });
			}
		},
		30_000,
	);
});
