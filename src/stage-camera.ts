/**
 * Geometry of a 3D stage: where screens stand, where the camera is at every frame and where a
 * point of a screen lands in the picture. Pure math without dependencies, shared by Node (camera
 * path, marks.json) and the three.js renderer, so both always agree.
 *
 * World: y up, the floor is y = 0, the audience looks along -z. Angles are degrees.
 */
export type Vec3 = [number, number, number];
export type DeviceFrame = "none" | "laptop" | "phone";

/** Vertical field of view of the stage camera. */
export const FOV = 30;
const TAN = Math.tan(((FOV / 2) * Math.PI) / 180);
const rad = (deg: number) => (deg * Math.PI) / 180;
const deg = (r: number) => (r * 180) / Math.PI;

/** Device dimensions in world units. `lean`: how far the screen tips back; `fit`: largest screen. */
export const DEVICES = {
	laptop: { fit: [3.2, 2.1], lean: 14, hinge: [0, 0.07, 0.02] as Vec3, chin: 0.135, depth: 2.2, bezel: 0.1 },
	phone: { fit: [1.5, 1.5], lean: 5, hinge: [0, 0.14, 0] as Vec3, chin: 0, depth: 0, bezel: 0.035 },
	none: { fit: [3.2, 2], lean: 3, hinge: [0, 0.16, 0] as Vec3, chin: 0, depth: 0, bezel: 0.01 },
} as const;

export interface Placement {
	frame: DeviceFrame;
	/** Screen size in world units (before `scale`). */
	width: number;
	height: number;
	/** Where the device stands (its hinge / bottom edge, on the floor). */
	position: Vec3;
	/** Turn around the vertical axis; positive turns the screen to its left (towards +x). */
	yaw: number;
	scale: number;
}

/** A screen's surface in the world. */
export interface ScreenPlane {
	center: Vec3;
	right: Vec3;
	up: Vec3;
	normal: Vec3;
	width: number;
	height: number;
}

const add = (a: Vec3, b: Vec3, s = 1): Vec3 => [a[0] + b[0] * s, a[1] + b[1] * s, a[2] + b[2] * s];
const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const rotX = (v: Vec3, d: number): Vec3 => {
	const c = Math.cos(rad(d));
	const s = Math.sin(rad(d));
	return [v[0], v[1] * c - v[2] * s, v[1] * s + v[2] * c];
};
const rotY = (v: Vec3, d: number): Vec3 => {
	const c = Math.cos(rad(d));
	const s = Math.sin(rad(d));
	return [v[0] * c + v[2] * s, v[1], -v[0] * s + v[2] * c];
};

/** Screen size (world units) of a device showing content with this aspect ratio. */
export function screenSize(frame: DeviceFrame, aspect: number): { width: number; height: number } {
	const [w, h] = DEVICES[frame].fit;
	return aspect > w / h ? { width: w, height: w / aspect } : { width: h * aspect, height: h };
}

export function screenPlane(p: Placement): ScreenPlane {
	const d = DEVICES[p.frame];
	const local = add(rotX([0, d.chin + p.height / 2, 0], -d.lean), d.hinge);
	const dir = (v: Vec3) => rotY(rotX(v, -d.lean), p.yaw);
	return {
		center: add(p.position, rotY([local[0] * p.scale, local[1] * p.scale, local[2] * p.scale], p.yaw)),
		right: dir([1, 0, 0]),
		up: dir([0, 1, 0]),
		normal: dir([0, 0, 1]),
		width: p.width * p.scale,
		height: p.height * p.scale,
	};
}

/** World point of a screen position (0-1, origin top left). */
export function pointOnScreen(s: ScreenPlane, u: number, v: number): Vec3 {
	return add(add(s.center, s.right, (u - 0.5) * s.width), s.up, (0.5 - v) * s.height);
}

export function screenCorners(s: ScreenPlane): Vec3[] {
	return [pointOnScreen(s, 0, 0), pointOnScreen(s, 1, 0), pointOnScreen(s, 0, 1), pointOnScreen(s, 1, 1)];
}

/** Points that bound a whole device (screen, bezel, laptop base) for framing. */
export function devicePoints(p: Placement): Vec3[] {
	const s = screenPlane(p);
	const d = DEVICES[p.frame];
	const b = d.bezel * p.scale;
	const points = screenCorners({ ...s, width: s.width + 2 * b, height: s.height + 2 * b });
	for (const x of [-1, 1]) {
		points.push(add(p.position, rotY([x * (p.width / 2 + d.bezel) * p.scale, 0, d.depth * p.scale], p.yaw)));
	}
	return points;
}

/** A camera looking at `target` from `yaw` (right of it) and `pitch` (above it). */
export interface View {
	target: Vec3;
	yaw: number;
	pitch: number;
	distance: number;
}

function axes(yaw: number, pitch: number): { right: Vec3; up: Vec3; back: Vec3 } {
	const cy = Math.cos(rad(yaw));
	const sy = Math.sin(rad(yaw));
	const cp = Math.cos(rad(pitch));
	const sp = Math.sin(rad(pitch));
	return { right: [cy, 0, -sy], up: [-sy * sp, cp, -cy * sp], back: [sy * cp, sp, cy * cp] };
}

export function cameraPosition(v: View): Vec3 {
	return add(v.target, axes(v.yaw, v.pitch).back, v.distance);
}

/** Where a world point lands in the picture (0-1, origin top left); null behind the camera. */
export function project(v: View, aspect: number, p: Vec3): { x: number; y: number; depth: number } | null {
	const a = axes(v.yaw, v.pitch);
	const rel = sub(p, v.target);
	const depth = v.distance - dot(rel, a.back);
	if (depth <= 0.01) return null;
	return {
		x: 0.5 + dot(rel, a.right) / (depth * TAN * aspect) / 2,
		y: 0.5 - dot(rel, a.up) / (depth * TAN) / 2,
		depth,
	};
}

/** Looks at a group of points so that all of them fit with a margin (0.1 = 10 % free on each side). */
export function frameView(points: Vec3[], yaw: number, pitch: number, aspect: number, margin = 0.1): View {
	const a = axes(yaw, pitch);
	const m = TAN * (1 - 2 * margin);
	let target = points.reduce((s, p) => add(s, p, 1 / points.length), [0, 0, 0] as Vec3);
	let distance = 1;
	for (let i = 0; i < 12; i++) {
		distance = Math.max(
			0.1,
			...points.map((p) => {
				const r = sub(p, target);
				return dot(r, a.back) + Math.max(Math.abs(dot(r, a.right)) / (m * aspect), Math.abs(dot(r, a.up)) / m);
			}),
		);
		// Recentre: move the middle of the projected bounds to the middle of the picture.
		const at = points.map((p) => project({ target, yaw, pitch, distance }, aspect, p) as { x: number; y: number });
		const mid = (k: "x" | "y") => (Math.min(...at.map((q) => q[k])) + Math.max(...at.map((q) => q[k]))) / 2 - 0.5;
		const dx = mid("x");
		const dy = mid("y");
		if (Math.abs(dx) + Math.abs(dy) < 1e-4) break;
		target = add(add(target, a.right, dx * 2 * distance * TAN * aspect), a.up, -dy * 2 * distance * TAN);
	}
	return { target, yaw, pitch, distance };
}

/** Looks at one point of a screen; angles are relative to the screen, `zoom` 1 fits the whole screen. */
export function screenView(
	s: ScreenPlane,
	opts: { u?: number; v?: number; yaw: number; pitch: number; zoom: number },
	aspect: number,
): View {
	const yaw = deg(Math.atan2(s.normal[0], s.normal[2])) + opts.yaw;
	const pitch = deg(Math.asin(Math.max(-1, Math.min(1, s.normal[1])))) + opts.pitch;
	const fit = frameView(screenCorners(s), yaw, pitch, aspect, 0.06);
	if (opts.u === undefined || opts.v === undefined) return { ...fit, distance: fit.distance / opts.zoom };
	return { target: pointOnScreen(s, opts.u, opts.v), yaw, pitch, distance: fit.distance / opts.zoom };
}

/** Critically damped spring with an exact step, so the motion is the same at any frame rate. */
class Spring {
	private x: number;
	private v = 0;
	private readonly w: number;
	constructor(x: number, w: number) {
		this.x = x;
		this.w = w;
	}
	step(target: number, dt: number): number {
		const d = this.x - target;
		const c = this.v + this.w * d;
		const e = Math.exp(-this.w * dt);
		this.x = target + (d + c * dt) * e;
		this.v = (this.v - this.w * c * dt) * e;
		return this.x;
	}
}

export interface CameraKey {
	atMs: number;
	view: View;
}

/** Spring stiffness (1/s): a move is ~95 % done after 1.4 s. */
const STIFFNESS = 3.4;

/** The camera for every output frame: glides to each key's view, with a slow drift on top. */
export function cameraPath(keys: CameraKey[], frames: number, fps: number, drift = 1): View[] {
	const flat = (v: View) => [...v.target, v.yaw, v.pitch, Math.log(v.distance)];
	const springs = flat(keys[0].view).map((x) => new Spring(x, STIFFNESS));
	const out: View[] = [];
	let k = 0;
	for (let f = 0; f < frames; f++) {
		const ms = (f * 1000) / fps;
		while (k + 1 < keys.length && keys[k + 1].atMs <= ms) k++;
		const goal = flat(keys[k].view);
		const [x, y, z, yaw, pitch, ld] = f === 0 ? goal : springs.map((s, i) => s.step(goal[i], 1 / fps));
		out.push({
			target: [x, y, z],
			yaw: yaw + drift * 1.6 * Math.sin(ms / 2600),
			pitch: pitch + drift * 0.6 * Math.sin(ms / 3300),
			distance: Math.exp(ld),
		});
	}
	return out;
}

/** Output pixels per source pixel at a screen point (> 1: the recording is magnified). */
export function magnification(v: View, at: Vec3, s: ScreenPlane, sourceWidth: number, outputHeight: number): number {
	const depth = v.distance - dot(sub(at, v.target), axes(v.yaw, v.pitch).back);
	return outputHeight / (2 * TAN * Math.max(0.01, depth)) / (sourceWidth / s.width);
}
