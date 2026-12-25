import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
	bucketMusicDurationMs,
	buildDuckingVolumeExpr,
	extractLyriaAudio,
	mergeMusicConfig,
	muxAudioTracks,
	normalizeMusicConfig,
	resolveMusicTrack,
} from "../src/music.ts";

function makeSineWav(durationSec = 0.8, freqHz = 220, sampleRate = 24000): Buffer {
	const numSamples = Math.round(durationSec * sampleRate);
	const dataSize = numSamples * 2;
	const buf = Buffer.alloc(44 + dataSize);
	buf.write("RIFF", 0);
	buf.writeUInt32LE(36 + dataSize, 4);
	buf.write("WAVE", 8);
	buf.write("fmt ", 12);
	buf.writeUInt32LE(16, 16);
	buf.writeUInt16LE(1, 20);
	buf.writeUInt16LE(1, 22);
	buf.writeUInt32LE(sampleRate, 24);
	buf.writeUInt32LE(sampleRate * 2, 28);
	buf.writeUInt16LE(2, 32);
	buf.writeUInt16LE(16, 34);
	buf.write("data", 36);
	buf.writeUInt32LE(dataSize, 40);
	for (let i = 0; i < numSamples; i++) {
		buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * 10000), 44 + i * 2);
	}
	return buf;
}

describe("music config & ducking helpers", () => {
	it("normalizes shorthand strings and buckets AI music durations to 5s steps", () => {
		expect(normalizeMusicConfig("./bed.mp3")).toEqual({ src: "./bed.mp3" });
		expect(normalizeMusicConfig({ src: "./bed.mp3", volume: 0.2 })).toEqual({ src: "./bed.mp3", volume: 0.2 });
		expect(normalizeMusicConfig(undefined)).toBeUndefined();

		expect(bucketMusicDurationMs(5_000)).toBe(10_000);
		expect(bucketMusicDurationMs(18_200)).toBe(25_000);
		expect(bucketMusicDurationMs(18_900)).toBe(25_000); // same cache bucket despite 700ms pacing change
	});

	it("mergeMusicConfig clears conflicting src vs provider/prompt overrides (#16)", () => {
		const baseFile = { src: "./bed.mp3", volume: 0.2 };
		const aiOverride = mergeMusicConfig(baseFile, { provider: "elevenlabs", prompt: "jazz" });
		expect(aiOverride).toEqual({ volume: 0.2, provider: "elevenlabs", prompt: "jazz" });
		expect(aiOverride?.src).toBeUndefined();

		const baseAi = { provider: "elevenlabs" as const, prompt: "jazz", volume: 0.2 };
		const fileOverride = mergeMusicConfig(baseAi, { src: "./other.mp3" });
		expect(fileOverride).toEqual({ volume: 0.2, src: "./other.mp3" });
		expect(fileOverride?.provider).toBeUndefined();
		expect(fileOverride?.prompt).toBeUndefined();

		const partialOverride = mergeMusicConfig(baseFile, { provider: "elevenlabs" });
		expect(partialOverride?.src).toBeUndefined();
		expect(partialOverride?.provider).toBe("elevenlabs");
	});

	it("builds smooth piecewise-linear ducking volume expressions and merges adjacent cues", () => {
		expect(buildDuckingVolumeExpr(0.2, 0.3, [])).toBe("0.2000");
		expect(buildDuckingVolumeExpr(0.2, 1, [[1, 3]])).toBe("0.2000");

		// Two cues separated by 0.2s (< rampDown+rampUp) should merge into a single smooth duck span
		const merged = buildDuckingVolumeExpr(0.2, 0.3, [
			[1.0, 2.5],
			[2.7, 4.0],
		]);
		expect(merged).toContain("0.2000*(1-0.7000*(");
		expect(merged.split("+").length).toBe(1); // merged into 1 term

		// Two cues separated by 3.0s should produce 2 distinct terms
		const separate = buildDuckingVolumeExpr(0.2, 0.3, [
			[1.0, 2.0],
			[5.0, 6.0],
		]);
		expect(separate.split("+").length).toBe(2);
	});

	it("extracts inline base64 audio from Gemini Interactions API variants", () => {
		const b64 = Buffer.from("fake-mp3-bytes").toString("base64");
		expect(extractLyriaAudio({ output_audio: { data: b64, mime_type: "audio/mp3" } })?.data.toString()).toBe(
			"fake-mp3-bytes",
		);
		expect(
			extractLyriaAudio({ outputs: [{ type: "audio", data: b64, mime_type: "audio/mp3" }] })?.data.toString(),
		).toBe("fake-mp3-bytes");
		expect(
			extractLyriaAudio({ steps: [{ content: [{ type: "audio", data: b64, mime_type: "audio/wav" }] }] })?.mimeType,
		).toBe("audio/wav");
		expect(extractLyriaAudio({ outputs: [{ type: "text", text: "no audio" }] })).toBeNull();
	});
});

describe("resolveMusicTrack", () => {
	it("resolves local files, caches HTTP URLs, and caches ElevenLabs + Gemini Lyria calls", async () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "demoreel-music-test-"));
		const cacheDir = path.join(tmp, "cache");
		try {
			// 1. Local file relative to baseDir
			const localBed = path.join(tmp, "bed.wav");
			fs.writeFileSync(localBed, makeSineWav(0.3));
			const rLocal = await resolveMusicTrack({ src: "./bed.wav" }, { durationMs: 5000, baseDir: tmp });
			expect(rLocal).toEqual({ filePath: localBed, cached: true, source: "file" });

			// 2. HTTP URL download + cache hit
			let urlCalls = 0;
			const fakeUrlFetch = (async () => {
				urlCalls++;
				return new Response(new Uint8Array(makeSineWav(0.3)), {
					status: 200,
					headers: { "content-type": "audio/wav" },
				});
			}) as unknown as typeof fetch;
			const rUrl1 = await resolveMusicTrack(
				{ src: "https://example.com/tracks/chill.wav", cacheDir },
				{ durationMs: 5000, fetchImpl: fakeUrlFetch },
			);
			const rUrl2 = await resolveMusicTrack(
				{ src: "https://example.com/tracks/chill.wav", cacheDir },
				{ durationMs: 5000, fetchImpl: fakeUrlFetch },
			);
			expect(urlCalls).toBe(1);
			expect(rUrl1.cached).toBe(false);
			expect(rUrl2.cached).toBe(true);
			expect(rUrl2.filePath).toBe(rUrl1.filePath);

			// 3. ElevenLabs Music POST + SHA-256 cache hit
			let elCalls = 0;
			let elBody: Record<string, unknown> = {};
			const fakeElFetch = (async (url: string, init?: RequestInit) => {
				elCalls++;
				expect(url).toBe("https://api.elevenlabs.io/v1/music");
				elBody = JSON.parse(String(init?.body ?? "{}"));
				return new Response(Buffer.from("el-mp3-data"), { status: 200 });
			}) as unknown as typeof fetch;
			const rEl1 = await resolveMusicTrack(
				{ provider: "elevenlabs", prompt: "minimal upbeat lo-fi synth", apiKey: "el-test", cacheDir },
				{ durationMs: 17_200, fetchImpl: fakeElFetch },
			);
			const rEl2 = await resolveMusicTrack(
				{ provider: "elevenlabs", prompt: "minimal upbeat lo-fi synth", apiKey: "el-test", cacheDir },
				{ durationMs: 17_800, fetchImpl: fakeElFetch }, // same 20s bucket -> cache hit!
			);
			expect(elCalls).toBe(1);
			expect(elBody).toMatchObject({ force_instrumental: true, music_length_ms: 20_000, model_id: "music_v2_5" });
			expect(rEl1.cached).toBe(false);
			expect(rEl2.cached).toBe(true);

			// 4. Google Lyria (Gemini Interactions API) + SHA-256 cache hit
			let lyriaCalls = 0;
			let lyriaBody: Record<string, unknown> = {};
			const b64 = Buffer.from("lyria-mp3-data").toString("base64");
			const fakeLyriaFetch = (async (url: string, init?: RequestInit) => {
				lyriaCalls++;
				expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/interactions");
				lyriaBody = JSON.parse(String(init?.body ?? "{}"));
				return new Response(JSON.stringify({ outputs: [{ type: "audio", data: b64, mime_type: "audio/mp3" }] }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}) as unknown as typeof fetch;
			const rLyria1 = await resolveMusicTrack(
				{ provider: "gemini", prompt: "clean ambient tech bed", apiKey: "gm-test", cacheDir },
				{ durationMs: 22_000, fetchImpl: fakeLyriaFetch },
			);
			const rLyria2 = await resolveMusicTrack(
				{ provider: "gemini", prompt: "clean ambient tech bed", apiKey: "gm-test", cacheDir },
				{ durationMs: 22_000, fetchImpl: fakeLyriaFetch },
			);
			expect(lyriaCalls).toBe(1);
			expect(lyriaBody.model).toBe("lyria-3-clip-preview");
			expect(String(lyriaBody.input)).toContain("instrumental only");
			expect(rLyria1.cached).toBe(false);
			expect(rLyria2.cached).toBe(true);
			expect(fs.readFileSync(rLyria2.filePath, "utf8")).toBe("lyria-mp3-data");
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});
});

describe("muxAudioTracks (real ffmpeg)", () => {
	const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;

	it.skipIf(!hasFfmpeg)("muxes looped music bed + ducked voiceover + VTT without re-encoding video", async () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "demoreel-mux-test-"));
		try {
			const videoPath = path.join(tmp, "demo.mp4");
			// Create a tiny 2.5s silent H.264 MP4
			const mk = spawnSync("ffmpeg", [
				"-y",
				"-loglevel",
				"error",
				"-f",
				"lavfi",
				"-i",
				"color=c=0x1e293b:s=320x180:d=2.5:r=15",
				"-c:v",
				"libx264",
				"-pix_fmt",
				"yuv420p",
				videoPath,
			]);
			expect(mk.status).toBe(0);

			const musicPath = path.join(tmp, "bed.wav");
			fs.writeFileSync(musicPath, makeSineWav(0.8, 220)); // shorter than 2.5s -> exercises -stream_loop -1
			const voiceDir = path.join(tmp, "voice");
			fs.mkdirSync(voiceDir, { recursive: true });
			fs.writeFileSync(path.join(voiceDir, "cue-01.wav"), makeSineWav(0.7, 520));

			const res = await muxAudioTracks(videoPath, {
				voiceCues: [
					{
						id: "cue-01",
						text: "Hello with ducked music.",
						startMs: 500,
						endMs: 1200,
						durationMs: 700,
						audioFile: "voice/cue-01.wav",
						timings: [
							{ text: "Hello", offsetMs: 0, durationMs: 150, estimated: false },
							{ text: "with", offsetMs: 150, durationMs: 150, estimated: false },
							{ text: "ducked", offsetMs: 300, durationMs: 200, estimated: false },
							{ text: "music.", offsetMs: 500, durationMs: 200, estimated: false },
						],
					},
				],
				musicPath,
				music: { volume: 0.2, duck: 0.25, fadeInMs: 300, fadeOutMs: 500, loop: true },
				outputDurationMs: 2500,
				baseDir: tmp,
				writeVtt: true,
			});

			expect(res.audioMuxed).toBe(true);
			expect(res.musicMuxed).toBe(true);
			expect(res.vttPath && fs.existsSync(res.vttPath)).toBe(true);

			const probe = spawnSync(
				"ffprobe",
				["-v", "error", "-show_entries", "stream=codec_type,codec_name,channels,sample_rate", "-of", "json", videoPath],
				{ encoding: "utf8" },
			);
			expect(probe.status).toBe(0);
			const streams = JSON.parse(probe.stdout).streams as Array<{
				codec_type: string;
				codec_name: string;
				channels?: number;
				sample_rate?: string;
			}>;
			expect(streams.some((s) => s.codec_type === "video")).toBe(true);
			expect(
				streams.some(
					(s) => s.codec_type === "audio" && s.codec_name === "aac" && s.channels === 2 && s.sample_rate === "48000",
				),
			).toBe(true);
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it.skipIf(!hasFfmpeg)("muxes audio and writes VTT cleanly for non-.mp4 output paths (#17)", async () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "demoreel-mux-ext-"));
		try {
			const musicPath = path.join(tmp, "bed.wav");
			fs.writeFileSync(musicPath, makeSineWav(0.8, 220));
			const voiceDir = path.join(tmp, "voice");
			fs.mkdirSync(voiceDir, { recursive: true });
			fs.writeFileSync(path.join(voiceDir, "cue-01.wav"), makeSineWav(0.5, 440));

			for (const name of ["clip.m4v", "clipnoext"]) {
				const videoPath = path.join(tmp, name);
				const mk = spawnSync("ffmpeg", [
					"-y",
					"-loglevel",
					"error",
					"-f",
					"lavfi",
					"-i",
					"color=c=0x1e293b:s=320x180:d=1.5:r=15",
					"-c:v",
					"libx264",
					"-pix_fmt",
					"yuv420p",
					"-f",
					"mp4",
					videoPath,
				]);
				expect(mk.status).toBe(0);

				const res = await muxAudioTracks(videoPath, {
					voiceCues: [
						{
							id: "cue-01",
							text: "Hello",
							startMs: 100,
							endMs: 600,
							durationMs: 500,
							audioFile: "voice/cue-01.wav",
							timings: [],
						},
					],
					musicPath,
					outputDurationMs: 1500,
					baseDir: tmp,
					writeVtt: true,
				});
				expect(res.audioMuxed).toBe(true);
				expect(res.musicMuxed).toBe(true);
				expect(res.vttPath).toBeTruthy();
				expect(res.vttPath).not.toBe(videoPath);
				expect(fs.existsSync(res.vttPath!)).toBe(true);
				expect(fs.readFileSync(res.vttPath!, "utf8")).toContain("WEBVTT");

				const probe = spawnSync(
					"ffprobe",
					["-v", "error", "-show_entries", "stream=codec_type", "-of", "csv=p=0", videoPath],
					{
						encoding: "utf8",
					},
				);
				expect(probe.status).toBe(0);
				const types = probe.stdout.trim().split(/\s+/);
				expect(types).toContain("video");
				expect(types).toContain("audio");
			}
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});
});
