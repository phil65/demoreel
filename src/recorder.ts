/**
 * Viewport recorder based on CDP `Page.startScreencast`.
 *
 * Every frame carries the compositor's swap timestamp, so we keep exact timing and later let
 * ffmpeg turn the variable-rate JPEG stream into a constant-rate H.264 MP4 (concat demuxer with
 * per-frame durations). Chromium only emits frames when something changes; idle periods simply
 * become long frame durations.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { CDPSession, Page } from "playwright";
import { ffmpegBin } from "./env.ts";

interface FrameInfo {
	file: string;
	/** epoch ms (compositor clock) */
	ts: number;
}

export interface ScreencastOptions {
	quality?: number;
	maxWidth: number;
	maxHeight: number;
}

export class ScreencastRecorder {
	private session: CDPSession | null = null;
	private frames: FrameInfo[] = [];
	private lastFrameData: string | null = null;
	private pending: Promise<unknown>[] = [];
	private writeError: Error | null = null;
	private stopTs = 0;
	private stoppedResult: { durationMs: number; frameCount: number } | null = null;
	private firstFrame: Promise<void>;
	private resolveFirst!: () => void;
	frameSize = { width: 0, height: 0 };
	private page: Page;
	private dir: string;
	private opts: ScreencastOptions;

	constructor(page: Page, dir: string, opts: ScreencastOptions) {
		this.page = page;
		this.dir = dir;
		this.opts = opts;
		fs.mkdirSync(dir, { recursive: true });
		this.firstFrame = new Promise((r) => {
			this.resolveFirst = r;
		});
	}

	/** Epoch ms of the first frame; all telemetry is expressed relative to this. */
	get t0(): number {
		return this.frames[0]?.ts ?? 0;
	}

	async start() {
		const session = await this.page.context().newCDPSession(this.page);
		this.session = session;
		session.on("Page.screencastFrame", (ev) => {
			const index = this.frames.length;
			// Skip byte-identical repaints (e.g. idle WebGL/Three.js requestAnimationFrame loops)
			// so encode() holds the previous frame and frameTimes reflects real visual changes.
			if (index > 0 && ev.data === this.lastFrameData) {
				session.send("Page.screencastFrameAck", { sessionId: ev.sessionId }).catch(() => {});
				return;
			}
			this.lastFrameData = ev.data;
			const file = path.join(this.dir, `f${String(index).padStart(6, "0")}.jpg`);
			const ts = (ev.metadata.timestamp ?? Date.now() / 1000) * 1000;
			this.frames.push({ file, ts });
			this.pending.push(
				fs.promises.writeFile(file, Buffer.from(ev.data, "base64")).catch((e) => {
					this.writeError ??= e;
				}),
			);
			if (index === 0) {
				this.frameSize = {
					width: Math.round(ev.metadata.deviceWidth * (ev.metadata.pageScaleFactor ?? 1)),
					height: Math.round(ev.metadata.deviceHeight * (ev.metadata.pageScaleFactor ?? 1)),
				};
				this.resolveFirst();
			}
			session.send("Page.screencastFrameAck", { sessionId: ev.sessionId }).catch(() => {});
		});
		await session.send("Page.startScreencast", {
			format: "jpeg",
			quality: this.opts.quality ?? 92,
			maxWidth: this.opts.maxWidth,
			maxHeight: this.opts.maxHeight,
			everyNthFrame: 1,
		});
		// Nudge a repaint so the first frame arrives even on a static page.
		await this.page.evaluate(() => {
			const el = document.createElement("div");
			el.style.cssText = "position:fixed;left:0;top:0;width:1px;height:1px;opacity:0.01;pointer-events:none";
			document.body.appendChild(el);
			requestAnimationFrame(() => requestAnimationFrame(() => el.remove()));
		});
		await this.firstFrame;
	}

	/** Recording-clock times (ms since the first frame) of all captured frames. */
	get frameTimes(): number[] {
		return this.frames.map((f) => Math.round((f.ts - this.t0) * 10) / 10);
	}

	/** Current time on the recording clock (ms since first frame). */
	now(): number {
		return Date.now() - this.t0;
	}

	async stop(): Promise<{ durationMs: number; frameCount: number }> {
		if (this.stoppedResult) return this.stoppedResult;
		this.stopTs = Date.now();
		await this.session?.send("Page.stopScreencast").catch(() => {});
		await Promise.all(this.pending);
		this.stoppedResult = { durationMs: this.stopTs - this.t0, frameCount: this.frames.length };
		return this.stoppedResult;
	}

	/**
	 * Encode the captured frames to a CFR H.264 MP4: for every output frame time we pick the
	 * latest captured frame (sample-and-hold) and pipe its JPEG to ffmpeg, so timing is exact.
	 */
	async encode(outPath: string, fps = 30) {
		if (this.writeError) throw this.writeError;
		const first = await fs.promises.readFile(this.frames[0].file);
		this.frameSize = jpegSize(first) ?? this.frameSize;
		const total = Math.max(1, Math.round(((this.stopTs - this.t0) / 1000) * fps));
		const ff = spawn(
			ffmpegBin(),
			[
				"-y",
				"-loglevel",
				"error",
				"-f",
				"image2pipe",
				"-framerate",
				String(fps),
				"-c:v",
				"mjpeg",
				"-i",
				"-",
				// JPEG frames are full-range BT.601. Chromium's decoder (OpenScreen's export) reads H.264
				// as limited-range BT.709, so convert (and tag) here or light greys clip to white.
				"-vf",
				"scale=trunc(iw/2)*2:trunc(ih/2)*2:in_range=full:out_range=limited:out_color_matrix=bt709:flags=bicubic+accurate_rnd+full_chroma_int,format=yuv420p",
				"-c:v",
				"libx264",
				"-preset",
				"veryfast",
				"-crf",
				"16",
				"-g",
				String(fps),
				"-color_range",
				"tv",
				"-colorspace",
				"bt709",
				"-color_primaries",
				"bt709",
				"-color_trc",
				"bt709",
				"-movflags",
				"+faststart",
				outPath,
			],
			{ stdio: ["pipe", "ignore", "pipe"] },
		);
		let err = "";
		ff.stderr.on("data", (d) => {
			err += d;
		});
		const done = new Promise<void>((resolve, reject) => {
			ff.on("error", reject);
			ff.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}: ${err}`))));
		});
		// If ffmpeg ends early, writing fails with EPIPE; `done` has the reason.
		ff.stdin.on("error", () => {});
		let ended = false;
		const end = done
			.catch(() => {})
			.then(() => {
				ended = true;
			});
		let idx = 0;
		let cachedIdx = -1;
		let cached: Buffer = first;
		for (let k = 0; k < total && !ended; k++) {
			const t = this.t0 + (k * 1000) / fps;
			while (idx + 1 < this.frames.length && this.frames[idx + 1].ts <= t) idx++;
			if (idx !== cachedIdx) {
				cached = await fs.promises.readFile(this.frames[idx].file);
				cachedIdx = idx;
			}
			if (!ff.stdin.write(cached)) await Promise.race([new Promise((r) => ff.stdin.once("drain", r)), end]);
		}
		ff.stdin.end();
		await done;
		return { outputFrames: total };
	}
}

/** Reads width/height from a JPEG's SOF marker. */
function jpegSize(buf: Buffer): { width: number; height: number } | null {
	let i = 2;
	while (i + 9 < buf.length) {
		if (buf[i] !== 0xff) return null;
		const marker = buf[i + 1];
		const len = buf.readUInt16BE(i + 2);
		if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
			return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
		}
		i += 2 + len;
	}
	return null;
}
