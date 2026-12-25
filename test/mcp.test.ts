import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseArgs } from "../src/args.ts";
import { loadScenario } from "../src/load.ts";
import { createMcpServer } from "../src/mcp.ts";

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
