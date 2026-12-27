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

describe.skipIf(!hasChromium)("Scene targeting, scrolling, iframes, actionability and navigation", () => {
	it("clicks and types into targets inside an iframe with accurate main-page coordinates (#4)", async () => {
		let outerVal = "";
		let innerVal = "";
		const css = "<!doctype html><style>body{margin:0}input{display:block;height:30px;width:120px}</style>";
		const res = await dryRunScenario({
			name: "iframe",
			viewport: { width: 640, height: 360 },
			async run(scene) {
				await scene.page.route("http://demo.test/**", (r) =>
					r.fulfill({
						contentType: "text/html",
						body:
							css +
							(r.request().url().endsWith("/in")
								? "<input id=inner>"
								: "<input id=outer><iframe src=/in style='position:absolute;left:300px;top:150px;width:200px;height:100px;border:4px solid #000;padding:6px'></iframe>"),
					}),
				);
				await scene.goto("http://demo.test/");
				const field = scene.page.frameLocator("iframe").locator("#inner");
				await scene.type(field, "hello");
				outerVal = await scene.page.locator("#outer").inputValue();
				innerVal = await field.inputValue();
			},
		});
		expect(res.ok).toBe(true);
		expect(outerVal).toBe("");
		expect(innerVal).toBe("hello");
		const box = res.actions.find((a) => a.kind === "type")?.box;
		expect(box).toBeTruthy();
		expect(box!.x).toBeGreaterThanOrEqual(308);
		expect(box!.y).toBeGreaterThanOrEqual(158);
	});

	it("scrolls targets inside scroll containers and horizontal scrollers into view (#5)", async () => {
		const head =
			"<!doctype html><script>addEventListener('mousedown',e=>window.hit=e.target.id||e.target.tagName,true)</script><style>body{margin:0}button{height:30px;display:block}</style>";
		const items = Array.from({ length: 60 }, (_, i) => `<button id=b${i}>b${i}</button>`).join("");
		const cases: Array<[string, string, string]> = [
			[
				"clipped-short-list",
				"#b5",
				`<div style="height:80px;overflow:auto">${items}</div><button id=other style="width:300px;height:200px">other</button>`,
			],
			["far-down-top-list", "#b20", `<div style="height:100px;overflow:auto">${items}</div>`],
			["right-of-viewport", "#x", `<div style="width:2000px"><button id=x style="margin-left:1200px">x</button></div>`],
			[
				"horizontal-scroller",
				"#x",
				`<div style="width:300px;overflow:auto"><div style="width:2000px"><button id=x style="margin-left:400px;width:80px">x</button></div></div>`,
			],
		];
		for (const [name, sel, body] of cases) {
			let hit = "";
			const res = await dryRunScenario({
				name,
				viewport: { width: 640, height: 360 },
				async run(scene) {
					await scene.goto(`data:text/html,${encodeURIComponent(head + body)}`);
					await scene.click(sel);
					hit = await scene.page.evaluate(() => (window as unknown as { hit?: string }).hit ?? "nothing");
				},
			});
			expect(res.ok, `${name}: ${res.error?.message}`).toBe(true);
			expect(hit, name).toBe(sel.slice(1));
		}
	});

	it("scrolls inside a container accurately under cssZoom (#13)", async () => {
		const url = `data:text/html,${encodeURIComponent(
			`<!doctype html><script>addEventListener('mousedown',e=>window.hit=e.target.id||e.target.tagName,true)</script><style>button{display:block;height:30px}</style><div id=list style="height:200px;overflow:auto">${Array.from({ length: 60 }, (_, i) => `<button id=b${i}>b${i}</button>`).join("")}</div>`,
		)}`;
		for (const id of ["b20", "b50"]) {
			let hit = "";
			const res = await dryRunScenario({
				name: `zoom-${id}`,
				viewport: { width: 640, height: 360 },
				cssZoom: 1.5,
				async run(scene) {
					await scene.goto(url);
					await scene.click(`#${id}`);
					hit = await scene.page.evaluate(() => (window as unknown as { hit?: string }).hit ?? "nothing");
				},
			});
			expect(res.ok, `${id}: ${res.error?.message}`).toBe(true);
			expect(hit, id).toBe(id);
		}
	});

	it("fails dryRun when target is covered or disabled, and tracks layout shifts during travel (#6)", async () => {
		const html = (body: string) =>
			`data:text/html,${encodeURIComponent(`<!doctype html><script>addEventListener('mousedown',e=>window.hit=e.target.id||e.target.tagName,true)</script><style>body{margin:0}button{display:block;width:200px;height:40px}</style>${body}`)}`;

		const covered = await dryRunScenario({
			name: "covered",
			viewport: { width: 640, height: 360 },
			async run(scene) {
				await scene.goto(
					html(`<button id=t>Save</button><div id=backdrop style="position:fixed;inset:0;background:#0008"></div>`),
				);
				await scene.click("#t");
			},
		});
		expect(covered.ok).toBe(false);
		expect(covered.error?.message).toMatch(/covered.*backdrop/i);

		const disabled = await dryRunScenario({
			name: "disabled",
			viewport: { width: 640, height: 360 },
			async run(scene) {
				await scene.goto(html(`<button id=t disabled>Save</button>`));
				await scene.click("#t");
			},
		});
		expect(disabled.ok).toBe(false);
		expect(disabled.error?.message).toMatch(/disabled/i);

		if (hasFfmpeg) {
			const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "demoreel-shift-"));
			try {
				let hit = "";
				await recordScenario(
					{
						name: "shift",
						viewport: { width: 640, height: 360 },
						async run(scene) {
							await scene.goto(
								html(
									`<button id=save>Save</button><button id=delete>Delete</button><script>setTimeout(()=>{const b=document.createElement('div');b.style.height='60px';document.body.prepend(b)},400)</script>`,
								),
							);
							await scene.click("#delete");
							hit = await scene.page.evaluate(() => (window as unknown as { hit?: string }).hit ?? "nothing");
						},
					},
					{ outDir: tmp },
				);
				expect(hit).toBe("delete");
			} finally {
				fs.rmSync(tmp, { recursive: true, force: true });
			}
		}
	}, 20_000);

	it.skipIf(!hasFfmpeg)(
		"click({ navigates: true }) records click endMs at press time and ends zoom on navigation (#10)",
		async () => {
			const srv = http.createServer((q, r) => {
				const send = (b: string) => r.writeHead(200, { "content-type": "text/html" }).end(b);
				if (q.url === "/next") setTimeout(() => send("<h1>New page</h1>"), 1200);
				else send("<a id=go href=/next style='position:absolute;right:20px;bottom:20px'>Next</a>");
			});
			await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
			const port = (srv.address() as { port: number }).port;
			const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "demoreel-nav-"));
			try {
				let newPageMs = 0;
				const rec = await recordScenario(
					{
						name: "nav",
						viewport: { width: 640, height: 360 },
						async run(scene) {
							await scene.goto(`http://127.0.0.1:${port}/`);
							scene.page.once("domcontentloaded", () => {
								newPageMs = scene.now();
							});
							await scene.click("#go", { navigates: true });
							await scene.pause(600);
						},
					},
					{ outDir: tmp },
				);
				const pressMs = rec.result.samples.find((s) => s.interactionType === "click")!.timeMs;
				const clickMarkMs = rec.marks.points[0].t * 1000;
				// Click mark must be right at press time (within ~250ms), NOT after the 1.2s page load
				expect(clickMarkMs - pressMs).toBeLessThan(350);
				expect(newPageMs - clickMarkMs).toBeGreaterThan(700);
				// A goto action is recorded for the navigation, and zoom ends before/at the new page
				expect(rec.result.actions.some((a) => a.kind === "goto")).toBe(true);
				for (const z of rec.zoomRegions) {
					expect(z.endMs).toBeLessThanOrEqual(newPageMs);
				}
			} finally {
				await new Promise<void>((r) => srv.close(() => r()));
				fs.rmSync(tmp, { recursive: true, force: true });
			}
		},
		20_000,
	);

	it.skipIf(!hasFfmpeg)(
		"keeps one zoom over two clicks on an ordinary page, waits like Playwright and always obeys scene.scroll()",
		async () => {
			const btn = "width:120px;height:40px";
			const page = (body: string) =>
				`data:text/html,${encodeURIComponent(`<!doctype html><body style="margin:0">${body}`)}`;
			const record = async (body: string, run: (scene: Scene) => Promise<unknown>) => {
				const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "demoreel-page-"));
				try {
					return await recordScenario(
						{
							name: "page",
							viewport: { width: 640, height: 360 },
							async run(scene) {
								await scene.goto(page(body));
								await run(scene);
							},
						},
						{ outDir: tmp },
					);
				} finally {
					fs.rmSync(tmp, { recursive: true, force: true });
				}
			};
			const both = async (scene: Scene) => {
				await scene.click("#a");
				await scene.click("#b");
			};
			const a = `<button id=a style="${btn}" onclick="location.hash='tab'"><span id=t style="pointer-events:none">A</span></button>`;
			const b = `<button id=b style="${btn}">B</button>`;
			const pages = [
				a + b, // #hash: the same page
				`<div style="height:60px;overflow:hidden"><div style="position:fixed;left:200px;top:150px">${a}${b}</div></div>`,
				`<style>html,body{height:100%}body{overflow-x:hidden}</style><div style="height:900px"></div>${a}${b}<div style="height:900px"></div>`,
			];
			for (const [i, body] of pages.entries()) {
				const rec = await record(body, both);
				expect(rec.zoomRegions, `page ${i}`).toHaveLength(1);
			}
			// An icon or text that lets clicks through, on a button that is enabled later.
			const later = await record(
				`${a.replace("<button", "<button disabled")}<script>setTimeout(()=>a.disabled=false,1500)</script>`,
				(s) => s.click("#t"),
			);
			expect(later.result.actions.some((x) => x.kind === "click")).toBe(true);
			let y = 0;
			await record(
				`<div style="height:300px"></div><h2 id=a>Pricing</h2><div style="height:1200px"></div>`,
				async (s) => {
					await s.scroll("#a");
					y = await s.page.evaluate(() => scrollY);
				},
			);
			expect(y).toBeGreaterThan(100);
		},
		60_000,
	);

	it("aims at the visible part of wrapped and cut-off links, also in an iframe", async () => {
		const wrapped = `<p style="width:300px;font:16px/40px sans-serif">Some words in front of it, then: <a id=t href="#x">read the documentation page</a> and more.</p>`;
		const cases = {
			wrapped,
			ellipsis: `<div style="width:120px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis"><a id=t href="#x">quarterly-report-final-version-2026-with-appendix-and-notes.pdf</a></div>`,
			clipped: `<div style="height:30px;overflow:hidden"><button id=t style="height:200px">tall</button></div>`,
			iframe: wrapped,
		};
		for (const [name, body] of Object.entries(cases)) {
			let hit = "";
			const res = await dryRunScenario({
				name,
				viewport: { width: 640, height: 360 },
				async run(scene) {
					const target = name === "iframe" ? scene.page.frameLocator("iframe").locator("#t") : scene.page.locator("#t");
					await scene.goto(
						`data:text/html,${encodeURIComponent(name === "iframe" ? `<iframe width=500 height=250 srcdoc='${body}'></iframe>` : body)}`,
					);
					await target.evaluate((el) => {
						el.addEventListener("click", (e) => {
							e.preventDefault();
							el.setAttribute("data-hit", el.id);
						});
					});
					await scene.click(target);
					hit = (await target.getAttribute("data-hit")) ?? "nothing";
				},
			});
			expect(res.ok, `${name}: ${res.error?.message}`).toBe(true);
			expect(hit, name).toBe("t");
		}
	});

	it("click({ navigates: true }) waits for the new page, also when it has the same address", async () => {
		let posts = 0;
		const srv = http.createServer((q, r) => {
			if (q.method === "POST") posts++;
			const body = `<p id=n>${posts} saved</p><form method=post><button id=save>Save</button></form>`;
			const spa = `<button id=tab onclick="setTimeout(()=>{history.pushState(0,'','/tab');n.textContent='tab'},200)">Tab</button>`;
			setTimeout(() => r.writeHead(200, { "content-type": "text/html" }).end(body + spa), 200);
		});
		await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
		const seen: (string | null)[] = [];
		try {
			const res = await dryRunScenario({
				name: "same-address",
				viewport: { width: 640, height: 360 },
				async run(scene) {
					await scene.goto(`http://127.0.0.1:${(srv.address() as { port: number }).port}/`);
					for (const target of ["#save", "#save", "#tab"]) {
						await scene.click(target, { navigates: true });
						seen.push(await scene.page.locator("#n").textContent());
					}
				},
			});
			expect(res.error).toBeUndefined();
			expect(seen).toEqual(["1 saved", "2 saved", "tab"]);
			expect(res.actions.filter((a) => a.kind === "goto")).toHaveLength(3);
		} finally {
			srv.closeAllConnections();
			srv.close();
		}
	});

	it("scroll({ by }) scrolls what scrolls in place of the page, and records nothing if nothing moved", async () => {
		const long = `<div style="height:2000px">content</div>`;
		const pages: Record<string, [string, string | null]> = {
			document: [long, "html"],
			"fixed shell": [
				`<style>body{height:100vh;overflow:hidden;display:flex}</style><nav style="width:100px;overflow:auto">${long}</nav><main style="flex:1;overflow:auto">${long}</main>`,
				"main",
			],
			"scrolling body": [
				`<style>html{height:100%;overflow:hidden}body{height:100%;overflow:auto}</style>${long}`,
				"body",
			],
			"cursor over an empty part": [
				`<main style="width:200px;height:200px;overflow:auto">${long}</main><aside style="width:50px;height:50px;overflow:auto">${long}</aside>`,
				"main",
			],
			"short page": ["short", null],
		};
		for (const [name, [body, scroller]] of Object.entries(pages)) {
			let moved: string[] = [];
			const res = await dryRunScenario({
				name: "scroll-by",
				viewport: { width: 640, height: 360 },
				async run(scene) {
					await scene.goto(`data:text/html,${encodeURIComponent(`<!doctype html><body style="margin:0">${body}`)}`);
					await scene.scroll({ by: 600 });
					moved = await scene.page.evaluate(() =>
						[...document.querySelectorAll("*")].filter((e) => e.scrollTop === 600).map((e) => e.localName),
					);
				},
			});
			expect(res.error, name).toBeUndefined();
			expect(moved, name).toEqual(scroller ? [scroller] : []);
			expect(res.actions.filter((a) => a.kind === "scroll").length, name).toBe(scroller ? 1 : 0);
		}
	});

	it("scrolls a target away from a sticky header or a fixed footer, but not below a dialog", async () => {
		const bar = (style: string) =>
			`<div style="left:0;width:100%;height:80px;background:#ccc;z-index:1;${style}">bar</div>`;
		const content = `<div style="height:1000px"></div><button id=t style="display:block;height:30px">Go</button><div style="height:1000px"></div>`;
		const header = bar("position:sticky;top:0") + content;
		const pages: Record<string, [string, number]> = {
			"sticky header": [header, 1050],
			"header in a web component": [
				`<x-bar style="display:block;position:sticky;top:0;z-index:1"></x-bar><script>document.querySelector("x-bar").attachShadow({mode:"open"}).innerHTML='${bar("")}'</script>${content}`,
				1050,
			],
			"bar around slotted text": [
				`<x-bar style="display:contents"><b style="display:block;height:80px">bar</b></x-bar><script>document.querySelector("x-bar").attachShadow({mode:"open"}).innerHTML='${bar("position:sticky;top:0").replace("bar<", "<slot></slot><")}'</script>${content}`,
				1050,
			],
			"header in a container": [`<main style="height:360px;overflow:auto">${header}</main>`, 1050],
			"fixed footer": [content + bar("position:fixed;bottom:0"), 700],
			dialog: [
				content + `<dialog id=d style="position:fixed;inset:0;margin:0;width:100%;height:100%">Hi</dialog>`,
				900,
			],
		};
		for (const [name, [body, top]] of Object.entries(pages)) {
			let hits = 0;
			const res = await dryRunScenario({
				name: "bar",
				viewport: { width: 640, height: 360 },
				async run(scene) {
					await scene.goto(`data:text/html,${encodeURIComponent(`<!doctype html><body style="margin:0">${body}`)}`);
					await scene.page.evaluate((y) => {
						(document.querySelector("main") ?? document.documentElement).scrollTop = y;
						document.querySelector("dialog")?.showModal();
						document.getElementById("t")!.onclick = () => document.body.setAttribute("data-hits", "1");
					}, top);
					await scene.click("#t").finally(async () => {
						hits = Number(await scene.page.locator("body").getAttribute("data-hits"));
					});
				},
			});
			const ok = name !== "dialog";
			expect(res.ok, `${name}: ${res.error?.message}`).toBe(ok);
			expect(hits, name).toBe(ok ? 1 : 0);
			expect(res.actions.filter((a) => a.kind === "scroll").length, name).toBe(ok ? 1 : 0);
		}
	});

	it("drag(from, to) re-reads source coordinates after preparing destination scrolls the page, and fails if source scrolls off-screen (#34)", async () => {
		const tracker =
			`<script>window.downOn=null;window.upOn=null;` +
			`addEventListener("mousedown",e=>window.downOn=e.target.id||e.target.tagName,true);` +
			`addEventListener("mouseup",e=>window.upOn=e.target.id||e.target.tagName,true);</script>`;
		const pageUrl = (body: string) => `data:text/html,${encodeURIComponent(`<!doctype html>${tracker}${body}`)}`;

		// Both elements fit in the 360px viewport simultaneously once scrolled.
		let downOn = "";
		let upOn = "";
		const bothFit = await dryRunScenario({
			name: "drag-scroll-page",
			viewport: { width: 640, height: 360 },
			async run(scene) {
				await scene.goto(
					pageUrl(
						`<style>body{margin:0;height:1200px}div{position:absolute;left:100px;width:120px;height:40px}</style>` +
							`<div id=from style="top:280px;background:blue">from</div>` +
							`<div id=to style="top:460px;background:green">to</div>`,
					),
				);
				await scene.drag("#from", "#to");
				const res = await scene.page.evaluate(() => ({
					downOn: (window as unknown as { downOn?: string }).downOn ?? "",
					upOn: (window as unknown as { upOn?: string }).upOn ?? "",
				}));
				downOn = res.downOn;
				upOn = res.upOn;
			},
		});
		expect(bothFit.ok, bothFit.error?.message).toBe(true);
		expect(downOn).toBe("from");
		expect(upOn).toBe("to");

		// Same inside a scrollable container where both items fit together.
		downOn = "";
		upOn = "";
		const inContainer = await dryRunScenario({
			name: "drag-scroll-container",
			viewport: { width: 640, height: 360 },
			async run(scene) {
				await scene.goto(
					pageUrl(
						`<style>body{margin:0}#box{position:relative;height:200px;width:300px;overflow:auto}.item{position:absolute;left:20px;width:120px;height:40px}</style>` +
							`<div id=box><div style="height:600px"></div><div id=from class=item style="top:140px">from</div><div id=to class=item style="top:260px">to</div></div>`,
					),
				);
				await scene.drag("#from", "#to");
				const res = await scene.page.evaluate(() => ({
					downOn: (window as unknown as { downOn?: string }).downOn ?? "",
					upOn: (window as unknown as { upOn?: string }).upOn ?? "",
				}));
				downOn = res.downOn;
				upOn = res.upOn;
			},
		});
		expect(inContainer.ok, inContainer.error?.message).toBe(true);
		expect(downOn).toBe("from");
		expect(upOn).toBe("to");

		// Too far apart to fit in the viewport simultaneously: must fail with a clear error.
		const tooFar = await dryRunScenario({
			name: "drag-too-far",
			viewport: { width: 640, height: 360 },
			async run(scene) {
				await scene.goto(
					pageUrl(
						`<style>body{margin:0;height:1600px}div{position:absolute;left:100px;width:120px;height:40px}</style>` +
							`<div id=from style="top:40px;background:blue">from</div>` +
							`<div id=to style="top:900px;background:green">to</div>`,
					),
				);
				await scene.drag("#from", "#to");
			},
		});
		expect(tooFar.ok).toBe(false);
		expect(tooFar.error?.message).toMatch(/cannot drag.*scrolled out of view/i);
	});
});
