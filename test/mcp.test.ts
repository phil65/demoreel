import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseArgs } from "../src/args.ts";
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
			"rezoom",
			"run_scenario",
		]);
		for (const tool of tools) {
			expect(tool.description).toBeTruthy();
			expect(tool.inputSchema.type).toBe("object");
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
