import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { deriveIdleRegions } from "../src/idle.ts";
import { buildMarks } from "../src/marks.ts";
import { stageLayout } from "../src/layout.ts";
import { DEFAULT_LOOK } from "../src/project.ts";
import { Scene } from "../src/scene.ts";
import type { VoiceCue } from "../src/types.ts";
import {
	buildVoiceVtt,
	chunkVoiceCaptions,
	createVoiceSynthesizer,
	findWordTiming,
	formatVoiceSummary,
	lintVoiceCues,
	VOICE_PROVIDERS,
	type SynthesizedCue,
	type VoiceSynthesizer,
} from "../src/voice.ts";

function fakeSynthesizer(durationMs = 1500): VoiceSynthesizer {
	return {
		async synthesize(text): Promise<SynthesizedCue> {
			const words = text.trim().split(/\s+/).filter(Boolean);
			const step = words.length ? Math.floor(durationMs / words.length) : durationMs;
			return {
				wav: Buffer.from("RIFF0000WAVE"),
				durationMs,
				sampleRate: 24000,
				channels: 1,
				timings: words.map((w, i) => ({
					text: w,
					offsetMs: i * step,
					durationMs: step,
					estimated: false,
				})),
			};
		},
	};
}

describe("voice utilities", () => {
	it("findWordTiming matches case-insensitively and ignores outer punctuation", () => {
		const timings = [
			{ text: "Click", offsetMs: 0, durationMs: 250, estimated: false },
			{ text: "Bracket,", offsetMs: 300, durationMs: 400, estimated: false },
			{ text: "then", offsetMs: 750, durationMs: 200, estimated: false },
			{ text: "drag", offsetMs: 1000, durationMs: 300, estimated: false },
			{ text: "radius.", offsetMs: 1350, durationMs: 350, estimated: false },
		];
		expect(findWordTiming(timings, "bracket")?.timing.offsetMs).toBe(300);
		expect(findWordTiming(timings, "RADIUS")?.timing.offsetMs).toBe(1350);
		expect(findWordTiming(timings, /drag/i)?.timing.offsetMs).toBe(1000);
		expect(findWordTiming(timings, "missing")).toBeNull();
	});

	it("findWordTiming preserves non-ASCII characters, ignores empty/punctuation queries, and prefers exact words over substrings (#32)", () => {
		const timings = [
			{ text: "Click", offsetMs: 0, durationMs: 200, estimated: false },
			{ text: "main", offsetMs: 300, durationMs: 200, estimated: false },
			{ text: "保存。", offsetMs: 1200, durationMs: 300, estimated: false },
			{ text: "in", offsetMs: 1800, durationMs: 150, estimated: false },
			{ text: "«Öffnen»", offsetMs: 2100, durationMs: 250, estimated: false },
			{ text: "Настройки,", offsetMs: 2400, durationMs: 300, estimated: false },
			{ text: "À", offsetMs: 2800, durationMs: 100, estimated: false },
			{ text: "नमस्ते!", offsetMs: 3000, durationMs: 300, estimated: false },
		];
		expect(findWordTiming(timings, "保存")).toMatchObject({ index: 2, timing: { offsetMs: 1200 } });
		expect(findWordTiming(timings, "in")).toMatchObject({ index: 3, timing: { offsetMs: 1800 } });
		expect(findWordTiming(timings, "ain")).toMatchObject({ index: 1, timing: { offsetMs: 300 } });
		expect(findWordTiming(timings, "öffnen")).toMatchObject({ index: 4, timing: { offsetMs: 2100 } });
		expect(findWordTiming(timings, "Настройки")).toMatchObject({ index: 5, timing: { offsetMs: 2400 } });
		expect(findWordTiming(timings, "à")).toMatchObject({ index: 6, timing: { offsetMs: 2800 } });
		expect(findWordTiming(timings, "नमस्ते")).toMatchObject({ index: 7, timing: { offsetMs: 3000 } });
		expect(findWordTiming(timings, "")).toBeNull();
		expect(findWordTiming(timings, "...")).toBeNull();
		expect(findWordTiming(timings, "不存在")).toBeNull();
	});

	it("buildVoiceVtt shifts timestamps through trim regions", () => {
		const cues: VoiceCue[] = [
			{
				id: "cue-01",
				text: "Hello world",
				startMs: 3000,
				endMs: 4200,
				durationMs: 1200,
				audioFile: "voice/cue-01.wav",
				timings: [
					{ text: "Hello", offsetMs: 0, durationMs: 500, estimated: false },
					{ text: "world", offsetMs: 600, durationMs: 600, estimated: false },
				],
			},
		];
		// Trim 0..2000ms shifts startMs from 3000ms -> 1000ms.
		const vtt = buildVoiceVtt(cues, [{ id: "trim-1", startMs: 0, endMs: 2000 }]);
		expect(vtt).toContain("WEBVTT");
		expect(vtt).toContain("00:00:01.000 --> 00:00:02.200");
		expect(vtt).toContain("Hello world");
	});

	it("deriveIdleRegions never cuts inside a voice cue", () => {
		const voiceCues: VoiceCue[] = [
			{
				id: "cue-01",
				text: "Narrating while holding the hero view.",
				startMs: 500,
				endMs: 4500,
				durationMs: 4000,
				audioFile: "voice/cue-01.wav",
				timings: [],
			},
		];
		const { trimRegions } = deriveIdleRegions({
			durationMs: 9000,
			actions: [],
			captions: [],
			voiceCues,
			samples: [],
			zoomRegions: [],
		});
		for (const t of trimRegions) {
			expect(t.startMs >= 4500 || t.endMs <= 500).toBe(true);
		}
		expect(trimRegions.length).toBeGreaterThan(0); // still trims the silent tail 4750..9000ms
	});

	it("buildMarks emits voice regions on output timestamps", () => {
		const vp = { width: 1280, height: 720 };
		const layout = stageLayout(vp, DEFAULT_LOOK);
		const marks = buildMarks({
			viewport: vp,
			durationMs: 5000,
			actions: [],
			captions: [],
			voiceCues: [
				{
					id: "cue-01",
					text: "Welcome!",
					startMs: 1000,
					endMs: 2500,
					durationMs: 1500,
					audioFile: "voice/cue-01.wav",
					timings: [],
				},
			],
			zoomRegions: [],
			layout,
			look: DEFAULT_LOOK,
		});
		const voiceMark = marks.regions.find((r) => r.kind === "voice");
		expect(voiceMark).toMatchObject({ start: 1, end: 2.5, label: "cue-01: Welcome!", kind: "voice" });
	});

	it("lintVoiceCues catches overlaps, end-clipping, and speech/action mismatches", () => {
		const cues: VoiceCue[] = [
			{
				id: "cue-01",
				text: "First beat",
				startMs: 0,
				endMs: 5000,
				durationMs: 5000,
				audioFile: "voice/cue-01.wav",
				timings: [],
				actionDurationMs: 800,
			},
			{
				id: "cue-02",
				text: "Second overlapping beat",
				startMs: 4500,
				endMs: 7000,
				durationMs: 2500,
				audioFile: "voice/cue-02.wav",
				timings: [],
			},
		];
		const findings = lintVoiceCues(cues, 6500);
		const codes = findings.map((f) => f.code);
		expect(codes).toContain("voice-overlap");
		expect(codes).toContain("voice-clipped-end");
		expect(codes).toContain("voice-longer-than-action");
		const summary = formatVoiceSummary(cues, 6500);
		expect(summary).toContain("Voiceover: 2 cues");
		expect(summary).toContain("voice-overlap");
	});

	it("chunkVoiceCaptions splits long cues into balanced word-timed captions and leaves short ones whole", () => {
		const shortCue: VoiceCue = {
			id: "cue-01",
			text: "Click deploy now.",
			startMs: 1000,
			endMs: 2200,
			durationMs: 1200,
			audioFile: "voice/cue-01.wav",
			timings: [
				{ text: "Click", offsetMs: 0, durationMs: 300, estimated: false },
				{ text: "deploy", offsetMs: 350, durationMs: 400, estimated: false },
				{ text: "now.", offsetMs: 800, durationMs: 350, estimated: false },
			],
		};
		expect(chunkVoiceCaptions(shortCue)).toEqual([{ text: "Click deploy now.", startMs: 1000, endMs: 2200 }]);

		const words = [
			"Open",
			"the",
			"settings",
			"drawer,",
			"paste",
			"your",
			"API",
			"key,",
			"and",
			"click",
			"Save",
			"now.",
		];
		const longCue: VoiceCue = {
			id: "cue-02",
			text: words.join(" "),
			startMs: 2000,
			endMs: 6800,
			durationMs: 4800,
			audioFile: "voice/cue-02.wav",
			timings: words.map((text, idx) => ({ text, offsetMs: idx * 380, durationMs: 320, estimated: false })),
		};
		const chunks = chunkVoiceCaptions(longCue, { maxWords: 7 });
		// 12 words -> 2 balanced chunks of 6 words each (no awkward 7 + 5 or orphan 1-word tail)
		expect(chunks).toHaveLength(2);
		expect(chunks[0]).toEqual({ text: "Open the settings drawer, paste your", startMs: 2000, endMs: 4280 });
		expect(chunks[1]).toEqual({ text: "API key, and click Save now.", startMs: 4280, endMs: 6800 });
	});
});

describe("Scene.say()", () => {
	it("records cues, writes wav files, supports callback + cue.at(), and honours captions:'burned'", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "demoreel-voice-test-"));
		try {
			let clockMs = 100;
			const scene = new Scene({} as never, { width: 1280, height: 720 }, async () => ({ now: () => clockMs }), {
				fast: true,
				voice: { captions: "burned" },
				voiceSynthesizer: fakeSynthesizer(1200),
				voiceOutDir: path.join(tmpDir, "voice"),
			});

			let callbackRan = false;
			const h1 = await scene.say("Click Bracket now.", async (cue) => {
				await cue.at("Bracket");
				clockMs += 400;
				callbackRan = true;
			});
			expect(callbackRan).toBe(true);
			expect(h1.cue.id).toBe("cue-01");
			expect(h1.cue.actionDurationMs).toBe(400);
			expect(fs.existsSync(path.join(tmpDir, h1.cue.audioFile))).toBe(true);
			expect(scene.captions).toHaveLength(1);
			expect(scene.captions[0].text).toBe("Click Bracket now.");

			const h2 = await scene.say("Second line.", { wait: false });
			await h2.done();
			expect(scene.voiceCues).toHaveLength(2);
			expect(scene.actions.filter((a) => a.kind === "say")).toHaveLength(2);
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("skips synthesis when voice.enabled is false but still runs callbacks", async () => {
		const scene = new Scene({} as never, { width: 1280, height: 720 }, async () => ({ now: () => 0 }), {
			fast: true,
			voice: { enabled: false },
		});
		let ran = false;
		await scene.say("Skipped narration", async () => {
			ran = true;
		});
		expect(ran).toBe(true);
		expect(scene.voiceCues).toHaveLength(0);
	});

	it("supports openrouter provider and enforces explicit apiKey for custom baseUrl", () => {
		expect(VOICE_PROVIDERS).toContain("openrouter");
		const synth = createVoiceSynthesizer({ provider: "openrouter", apiKey: "or-test" });
		expect(typeof synth.synthesize).toBe("function");

		// OpenAI-compatible custom baseUrl works without an API key (uses placeholder "local" in anyvoice >=0.5).
		const localOpenAi = createVoiceSynthesizer({ provider: "openai", baseUrl: "http://127.0.0.1:8880/v1" });
		expect(typeof localOpenAi.synthesize).toBe("function");

		// Non-OpenAI providers with a custom baseUrl require an explicit apiKey (never send env key).
		expect(() => createVoiceSynthesizer({ provider: "openrouter", baseUrl: "http://127.0.0.1:9999/v1" })).toThrow(
			/failed to initialise voice provider "openrouter"/,
		);
	});
});
