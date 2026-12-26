import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import module from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseArgs } from "../src/args.ts";
import { launchChromium } from "../src/env.ts";
import { loadScenario } from "../src/load.ts";
import { createMcpServer } from "../src/mcp.ts";

const hasChromium = await launchChromium()
	.then(async (b) => {
		await b.close();
		return true;
	})
	.catch(() => false);
const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;

describe("demoreel MCP server", () => {
	const server = createMcpServer();
	const client = new Client({ name: "demoreel-test", version: "1.0.0" });

	beforeAll(async () => {
		const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
		await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
	});

	afterAll(async () => {
		await client.close();
		await server.close();
	});

	it("exposes all demoreel workflow tools with schemas", async () => {
		const { tools } = await client.listTools();
		const names = tools.map((t) => t.name).sort();
		expect(names).toEqual([
			"doctor",
			"dry_run_scenario",
			"export_gif",
			"inspect_frame",
			"inspect_page",
			"render_stage",
			"rezoom",
			"run_scenario",
		]);
		for (const tool of tools) {
			expect(tool.description).toBeTruthy();
			expect(tool.inputSchema.type).toBe("object");
		}
	});

	it("marks only tools as read-only that run no scenario and write no file", async () => {
		const { tools } = await client.listTools();
		expect(tools.filter((t) => t.annotations?.readOnlyHint).map((t) => t.name)).toEqual(["doctor"]);
	});

	it("returns a helpful error if inspect_page is given a PNG path", async () => {
		const res = await client.callTool({ name: "inspect_page", arguments: { target: "out/demo/sheet.png" } });
		expect(res.isError).toBe(true);
		const text = (res.content as Array<{ type: string; text?: string }>)[0]?.text ?? "";
		expect(text).toContain("inspect_frame");
	});

	it("loadScenario busts Node ESM cache when a scenario file is edited", async () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "demoreel-load-"));
		const f = path.join(tmp, "demo.mjs");
		try {
			fs.writeFileSync(f, `export default { name: "v1", async run() {} };\n`);
			const s1 = await loadScenario(f);
			expect(s1.name).toBe("v1");
			fs.writeFileSync(f, `export default { name: "v2", async run() {} };\n`);
			const s2 = await loadScenario(f);
			expect(s2.name).toBe("v2");
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it.skipIf(typeof module.registerHooks !== "function")("loadScenario reloads the files a scenario imports", () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "demoreel-helper-"));
		const write = (file: string, code: string) => {
			fs.mkdirSync(path.dirname(path.join(tmp, file)), { recursive: true });
			fs.writeFileSync(path.join(tmp, file), code);
		};
		try {
			write(
				"demo.mjs",
				`import { name } from "./lib/index.mjs"; import { loads } from "pkg"; import "#pkg"; export default { name: name + loads, async run() {} };`,
			);
			write("package.json", `{ "type": "module", "imports": { "#pkg": "pkg" } }`);
			write("lib/index.mjs", `export { name } from "../name.mjs";`);
			write("name.mjs", `export const name = "old";`);
			// Packages keep their state, like the browser they may hold.
			write("node_modules/pkg/package.json", `{ "name": "pkg", "type": "module", "exports": "./index.js" }`);
			write("node_modules/pkg/index.js", `import "./count.js"; export const loads = globalThis.pkgLoads;`);
			write("node_modules/pkg/count.js", `globalThis.pkgLoads = (globalThis.pkgLoads ?? 0) + 1;`);
			// In its own process: vitest loads modules in another way.
			const url = (file: string) => JSON.stringify(pathToFileURL(file).href);
			const script = `import fs from "node:fs"; import { loadScenario } from ${url(path.join(import.meta.dirname, "../src/load.ts"))};
				Date.now = () => 1; // edits within a millisecond
				const load = async () => console.log((await loadScenario(${JSON.stringify(path.join(tmp, "demo.mjs"))})).name);
				await load();
				fs.writeFileSync(new URL(${url(path.join(tmp, "name.mjs"))}), 'export const name = "new";');
				await load();`;
			const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });
			expect(r.stdout.trim().split(/\r?\n/), r.stderr).toEqual(["old1", "new1"]);
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it.skipIf(!hasChromium)(
		"parallel inspect_page and dry_run_scenario calls return distinct screenshots without colliding (#11)",
		async () => {
			const srv = http.createServer((req, res) => {
				const color = (req.url ?? "/red").slice(1) || "red";
				res.writeHead(200, { "content-type": "text/html" }).end(`<body style="margin:0;background:${color}"></body>`);
			});
			await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
			const port = (srv.address() as { port: number }).port;
			const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "demoreel-mcp-par-"));
			try {
				const colors = ["red", "green", "blue"];
				const hashImg = (res: Awaited<ReturnType<typeof client.callTool>>) => {
					const img = (res.content as Array<{ type: string; data?: string }>).find((c) => c.type === "image");
					return img?.data ? crypto.createHash("md5").update(img.data).digest("hex").slice(0, 8) : null;
				};
				const inspectColor = async (c: string) =>
					hashImg(
						await client.callTool({
							name: "inspect_page",
							arguments: { target: `http://127.0.0.1:${port}/${c}`, viewport: "160x100" },
						}),
					);
				const expected: (string | null)[] = [];
				for (const c of colors) expected.push(await inspectColor(c));
				expect(new Set(expected).size).toBe(3);
				for (let i = 0; i < 3; i++) {
					const got = await Promise.all(colors.map(inspectColor));
					expect(got).toEqual(expected);
				}

				const scenPaths = colors.map((c) => {
					const p = path.join(tmp, `${c}.scenario.mjs`);
					fs.writeFileSync(
						p,
						`export default { name: "${c}", viewport: { width: 160, height: 100 }, async run(s) { await s.goto("http://127.0.0.1:${port}/${c}"); throw new Error("boom-${c}"); } };`,
					);
					return p;
				});
				const dryFail = async (p: string) =>
					hashImg(await client.callTool({ name: "dry_run_scenario", arguments: { scenarioPath: p } }));
				const expectedFail: (string | null)[] = [];
				for (const p of scenPaths) expectedFail.push(await dryFail(p));
				expect(new Set(expectedFail).size).toBe(3);
				for (let i = 0; i < 3; i++) {
					const got = await Promise.all(scenPaths.map(dryFail));
					expect(got).toEqual(expectedFail);
				}
			} finally {
				await new Promise<void>((r) => srv.close(() => r()));
				fs.rmSync(tmp, { recursive: true, force: true });
			}
		},
		30_000,
	);

	it.skipIf(!hasChromium || !hasFfmpeg)(
		"run_scenario and rezoom surface render warnings (#12)",
		async () => {
			const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "demoreel-mcp-warn-"));
			const prevKey = process.env.ELEVENLABS_API_KEY;
			delete process.env.ELEVENLABS_API_KEY;
			try {
				const scenPath = path.join(tmp, "warn.scenario.mjs");
				const outDir = path.join(tmp, "out");
				fs.writeFileSync(
					scenPath,
					`export default { name: "warn", viewport: { width: 320, height: 180 }, music: { provider: "elevenlabs", prompt: "calm piano" }, cursor: { size: 32 }, async run(s) { await s.goto("data:text/html,<h1>x</h1>"); } };`,
				);
				const runRes = await client.callTool({
					name: "run_scenario",
					arguments: { scenarioPath: scenPath, outDir, quality: "source", fps: 10, frames: 4 },
				});
				const runSummary = JSON.parse((runRes.content as Array<{ type: string; text: string }>)[0].text) as {
					warnings?: string[];
				};
				expect(runSummary.warnings?.some((w) => /ELEVENLABS_API_KEY/i.test(w))).toBe(true);
				expect(runSummary.warnings?.some((w) => /cursor\.size/i.test(w))).toBe(true);

				const rezoomRes = await client.callTool({
					name: "rezoom",
					arguments: { outDir, quality: "source", fps: 10, frames: 4 },
				});
				const rezoomSummary = JSON.parse((rezoomRes.content as Array<{ type: string; text: string }>)[0].text) as {
					warnings?: string[];
				};
				expect(rezoomSummary.warnings?.some((w) => /ELEVENLABS_API_KEY/i.test(w))).toBe(true);
				expect(rezoomSummary.warnings?.some((w) => /cursor\.size/i.test(w))).toBe(true);
			} finally {
				if (prevKey !== undefined) process.env.ELEVENLABS_API_KEY = prevKey;
				fs.rmSync(tmp, { recursive: true, force: true });
			}
		},
		60_000,
	);
});

describe("demoreel mcp over stdio", () => {
	it("keeps the output of a scenario file out of the protocol stream", async () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "demoreel-stdio-"));
		const scenarioPath = path.join(tmp, "noisy.mjs");
		// No run(), so the call ends with an error result before a browser is needed.
		fs.writeFileSync(
			scenarioPath,
			`console.log("log line"); process.stdout.write("no newline"); export default { name: "noisy" };\n`,
		);
		const cli = path.join(import.meta.dirname, "../src/cli.ts");
		const transport = new StdioClientTransport({ command: process.execPath, args: [cli, "mcp"], stderr: "pipe" });
		let stderr = "";
		transport.stderr?.on("data", (chunk) => {
			stderr += chunk;
		});
		const client = new Client({ name: "demoreel-test", version: "1.0.0" });
		try {
			await client.connect(transport);
			const res = await client.callTool({ name: "dry_run_scenario", arguments: { scenarioPath } }, { timeout: 10_000 });
			expect(res.isError).toBe(true);
			expect(stderr).toContain("log line");
			expect(stderr).toContain("no newline");
		} finally {
			await client.close();
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});
});

describe("frame and mcp CLI flags", () => {
	it("parses frame and mcp commands", () => {
		const f = parseArgs(["frame", "out/demo", "12.5", "--out", "check.png"]);
		expect(f.command).toBe("frame");
		expect(f.positionals).toEqual(["out/demo", "12.5"]);
		expect(f.flags).toEqual({ out: "check.png" });

		const m = parseArgs(["mcp"]);
		expect(m.command).toBe("mcp");
		expect(m.positionals).toEqual([]);
	});
});
