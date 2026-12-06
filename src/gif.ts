/** Two-pass palette-optimised GIF export from a rendered MP4 via ffmpeg. */
import fs from "node:fs";
import path from "node:path";
import { checkFfmpeg, ffmpegBin, run } from "./env.ts";

export interface GifOptions {
	/** Output frame rate (default 12). */
	fps?: number;
	/** Output width in px, height preserves aspect ratio (default 960; 0 keeps source width). */
	width?: number;
	/** Loop count: 0 = infinite (default), -1 = no loop, N = loop N times. */
	loop?: number;
}

export interface GifResult {
	outputPath: string;
	bytes: number;
	fps: number;
	width: number;
}

/** Converts an MP4 video into a crisp palette-optimised GIF suitable for READMEs and docs. */
export async function exportGif(videoPath: string, outPath?: string, opts: GifOptions = {}): Promise<GifResult> {
	checkFfmpeg();
	const src = path.resolve(videoPath);
	const dst = path.resolve(outPath ?? src.replace(/\.\w+$/, ".gif"));
	const fps = Math.max(1, Math.min(30, Math.round(opts.fps ?? 12)));
	const width = opts.width === 0 ? 0 : Math.max(120, Math.round(opts.width ?? 960));
	const loop = opts.loop ?? 0;

	fs.mkdirSync(path.dirname(dst), { recursive: true });
	const scale = width > 0 ? `,scale=${width}:-2:flags=lanczos` : "";
	const filter = `fps=${fps}${scale},split[s0][s1];[s0]palettegen=stats_mode=diff[p];[s1][p]paletteuse=dither=bayer:bayer_scale=3`;
	await run(ffmpegBin(), ["-y", "-loglevel", "error", "-i", src, "-vf", filter, "-loop", String(loop), dst]);
	const { size } = fs.statSync(dst);
	return { outputPath: dst, bytes: size, fps, width };
}
