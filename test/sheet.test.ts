import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { extractFrame } from "../src/sheet.ts";

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;

describe.skipIf(!hasFfmpeg)("extractFrame", () => {
	it("gives the last frame for times after it: low frame rates, audio longer than the picture", async () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "demoreel-frame-"));
		// The last of ten frames is white.
		const make = (name: string, fps: number, audio: string[] = []) => {
			const file = path.join(tmp, name);
			const video = `color=black:s=64x36:r=${fps}:d=${10 / fps},drawbox=c=white:t=fill:enable='gte(n,9)'`;
			const r = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", video, ...audio, "-pix_fmt", "yuv420p", file]);
			expect(r.stderr.toString()).toBe("");
			return file;
		};
		const silence = ["-f", "lavfi", "-i", "anullsrc=d=4"];
		try {
			const files = [make("5.mp4", 5), make("10.mp4", 10), make("30.mp4", 30), make("audio.mp4", 10, silence)];
			for (const file of files) {
				const r = await extractFrame(file, 99);
				const gray = spawnSync("ffmpeg", ["-v", "error", "-i", r.outPng, "-pix_fmt", "gray", "-f", "rawvideo", "-"]);
				expect(gray.stdout[100], path.basename(file)).toBeGreaterThan(200);
				expect(r.seconds).toBeLessThan(r.duration);
			}
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});
});
