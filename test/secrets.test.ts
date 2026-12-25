import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { launchChromium } from "../src/env.ts";
import { dryRunScenario, saveStorageState } from "../src/record.ts";
import type { Scene } from "../src/scene.ts";

const hasChromium = await launchChromium()
	.then(async (b) => {
		await b.close();
		return true;
	})
	.catch(() => false);

describe.skipIf(!hasChromium)("typed secrets", () => {
	it("stay out of the recorded actions, but are typed", async () => {
		const body = `<!doctype html><style>input{display:block;height:30px}</style>
			<input id=user><input id=pass type=password><input id=shown autocomplete="section-a current-password">
			<input id=code autocomplete=one-time-code><input id=dots style="-webkit-text-security:disc"><input id=key>
			<label id=label>New password <input id=labelled type=password></label><x-field id=host style="display:block"></x-field>
			<script>document.getElementById("host").attachShadow({mode:"open",delegatesFocus:true}).innerHTML="<input type=password>"</script>`;
		const typed: Array<[string, Parameters<Scene["type"]>[2]?]> = [
			["#user"],
			["#pass"],
			["#shown"],
			["#code"],
			["#dots"],
			["#key", { secret: true }],
			["#label"],
			["#host"],
			["#pass", { secret: false, clear: true }],
		];
		let values: string[] = [];
		const res = await dryRunScenario({
			name: "secrets",
			viewport: { width: 640, height: 360 },
			async run(scene) {
				await scene.goto(`data:text/html,${encodeURIComponent(body)}`);
				for (const [target, opts] of typed) await scene.type(target, "S3cret", opts);
				values = await scene.page.evaluate(() => [...document.querySelectorAll("input")].map((i) => i.value));
			},
		});
		expect(res.error?.message).toBeUndefined();
		expect(values).toEqual(Array.from({ length: 7 }, () => "S3cret"));
		const texts = res.actions.filter((a) => a.kind === "type").map((a) => `${a.label} ${a.text}`);
		expect(texts).toEqual(
			typed.map(([target], i) => `${target} ${i === 0 || i === typed.length - 1 ? "S3cret" : "••••••••"}`),
		);
	});
});

describe.skipIf(process.platform === "win32")("saveStorageState", () => {
	it("writes a file that only the current user can read, also over an older one", () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "demoreel-login-"));
		const mode = (file: string) => (fs.statSync(file).mode & 0o777).toString(8);
		try {
			const fresh = path.join(tmp, ".demoreel", "auth.json");
			saveStorageState(fresh, { cookies: [] });
			expect([mode(fresh), mode(path.dirname(fresh))]).toEqual(["600", "700"]);
			const old = path.join(tmp, "old.json");
			fs.writeFileSync(old, "{}");
			fs.chmodSync(old, 0o644);
			saveStorageState(old, { cookies: [], origins: [] });
			expect(mode(old)).toBe("600");
			expect(JSON.parse(fs.readFileSync(old, "utf8"))).toEqual({ cookies: [], origins: [] });
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});
});
