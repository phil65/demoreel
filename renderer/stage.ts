/**
 * 3D stage renderer: draws a StagePlan (src/stage.ts) with three.js. Each recording runs through
 * OpenScreen's own FrameRenderer (cursor, blur, arrows, images), whose canvas is the texture of a
 * screen; captions and keycaps are drawn flat on top by OpenScreen's annotation renderer.
 */
import * as THREE from "three";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { RoundedBoxGeometry } from "three/examples/jsm/geometries/RoundedBoxGeometry.js";
import type { AnnotationRegion } from "@/components/video-editor/types";
import { renderAnnotations } from "@/lib/exporter/annotationRenderer";
import { FrameRenderer } from "@/lib/exporter/frameRenderer";
import { VideoMuxer } from "@/lib/exporter/muxer";
import { StreamingVideoDecoder } from "@/lib/exporter/streamingDecoder";
import type { PlannedScreen, StagePlan } from "../src/stage";
import { DEVICES, FOV, type Placement } from "../src/stage-camera";

export interface StageRequest {
	plan: StagePlan;
	/** Media URL per screen id. */
	urls: Record<string, string>;
	/** Software rendering: skip what is slow there. */
	software: boolean;
}

const deg = THREE.MathUtils.degToRad;

// --- Screen content --------------------------------------------------------------------------------

interface ScreenContent {
	texture: THREE.Texture;
	/** Advances to the next output frame; false once the recording has ended (the last frame stays). */
	next(): Promise<boolean>;
	close(): void;
}

/**
 * OpenScreen's decoder pushes frames, the stage pulls them: every decoded frame waits until the
 * stage asks for it, so several recordings stay in step and at most one frame each is in flight.
 */
class VideoContent implements ScreenContent {
	texture!: THREE.CanvasTexture;
	private readonly decoder = new StreamingVideoDecoder();
	private renderer: FrameRenderer | null = null;
	private done = false;
	private closed = false;
	private error: unknown = null;
	/** Set while `next()` waits for a frame. */
	private arrived: (() => void) | null = null;
	/** Set while the decoder waits for `next()`. */
	private wanted: (() => void) | null = null;

	async init(screen: PlannedScreen, url: string, fps: number, platform: string) {
		const info = await this.decoder.loadMetadata(url);
		const { cursor, content } = screen;
		const samples = screen.samples.map((s) => ({
			assetId: null,
			visible: true,
			cursorType: "arrow",
			interactionType: "move",
			...s,
		}));
		const renderer = new FrameRenderer({
			...content,
			videoWidth: info.width,
			videoHeight: info.height,
			wallpaper: "#000000",
			zoomRegions: [],
			showShadow: false,
			shadowIntensity: 0,
			showBlur: false,
			motionBlurAmount: 0,
			borderRadius: 0,
			padding: 0,
			cropRegion: { x: 0, y: 0, width: 1, height: 1 },
			cursorRecordingData: (cursor.show ? { version: 2, provider: "none", assets: [], samples } : null) as never,
			cursorScale: cursor.show ? cursor.size : 0,
			cursorSmoothing: cursor.smoothing,
			cursorMotionBlur: cursor.motionBlur,
			cursorClickBounce: cursor.clickBounce,
			cursorClipToBounds: true,
			cursorTheme: "default",
			annotationRegions: screen.annotations as AnnotationRegion[],
			// Annotation strokes are sized for a 720 px high preview.
			previewWidth: (720 * content.width) / content.height,
			previewHeight: 720,
			cursorTelemetry: samples.map((s) => ({
				timeMs: s.timeMs,
				cx: s.cx,
				cy: s.cy,
				interactionType: s.interactionType,
			})) as never,
			cursorClickTimestamps: samples.filter((s) => s.interactionType === "click").map((s) => s.timeMs),
			platform,
		});
		this.renderer = renderer;
		await renderer.initialize();
		this.texture = new THREE.CanvasTexture(renderer.getCanvas());
		const { changes } = screen;
		let drawnMs = Number.NEGATIVE_INFINITY;
		void this.decoder
			.decodeAll(fps, screen.trimRegions, screen.speedRegions, async (frame, _exportUs, sourceMs) => {
				try {
					if (!this.arrived && !this.closed) await new Promise<void>((resolve) => (this.wanted = resolve));
					if (this.closed) return;
					// Skip frames that look like the one drawn last.
					if (!changes || drawnMs < 0 || changes.some(([from, to]) => from <= sourceMs && to >= drawnMs)) {
						await renderer.renderFrame(frame, sourceMs * 1000, null);
						this.texture.needsUpdate = true;
						drawnMs = sourceMs;
					}
				} finally {
					frame.close();
				}
				this.settle();
			})
			.catch((e) => {
				this.error = e;
			})
			.finally(() => {
				this.done = true;
				this.settle();
			});
		if (!(await this.next())) throw new Error(`"${screen.id}" has no video frames`);
	}

	private settle() {
		const arrived = this.arrived;
		this.arrived = null;
		arrived?.();
	}

	async next() {
		if (!this.done) {
			await new Promise<void>((resolve) => {
				this.arrived = resolve;
				const wanted = this.wanted;
				this.wanted = null;
				wanted?.();
			});
		}
		if (this.error) throw this.error;
		return !this.done;
	}

	close() {
		this.closed = true;
		this.wanted?.();
		this.decoder.cancel();
		this.decoder.destroy();
		this.renderer?.destroy();
	}
}

async function loadContent(screen: PlannedScreen, url: string, fps: number, platform: string): Promise<ScreenContent> {
	if (screen.kind === "image") {
		const texture = await new THREE.TextureLoader().loadAsync(url);
		return { texture, next: async () => false, close: () => {} };
	}
	const video = new VideoContent();
	try {
		await video.init(screen, url, fps, platform);
	} catch (e) {
		video.close();
		throw e;
	}
	return video;
}

/**
 * OpenScreen copies every frame through the CPU on Linux, because drawing a WebGL canvas into a 2D
 * canvas fails silently on some systems. That copy takes most of the render time, so try it: if
 * colours survive WebGL -> 2D canvas here, the direct path is safe.
 */
function directCopyWorks(): boolean {
	const size = 64;
	const source = document.createElement("canvas");
	source.width = source.height = size;
	const gl = source.getContext("webgl2", { preserveDrawingBuffer: false });
	const target = document.createElement("canvas");
	target.width = target.height = size;
	const ctx = target.getContext("2d");
	if (!gl || !ctx) return false;
	let ok = true;
	for (const [r, g, b] of [
		[1, 0, 0],
		[0, 0.6, 0.2],
		[0.2, 0.4, 1],
	]) {
		gl.clearColor(r, g, b, 1);
		gl.clear(gl.COLOR_BUFFER_BIT);
		ctx.clearRect(0, 0, size, size);
		ctx.drawImage(source, 0, 0);
		const px = ctx.getImageData(size / 2, size / 2, 1, 1).data;
		ok &&= [r, g, b, 1].every((v, i) => Math.abs(px[i] - v * 255) <= 3);
	}
	gl.getExtension("WEBGL_lose_context")?.loseContext();
	return ok;
}

// --- Devices ---------------------------------------------------------------------------------------

function roundedShape(w: number, h: number, r: number): THREE.Shape {
	const x = w / 2 - r;
	const y = h / 2 - r;
	return new THREE.Shape()
		.absarc(x, y, r, 0, Math.PI / 2, false)
		.absarc(-x, y, r, Math.PI / 2, Math.PI, false)
		.absarc(-x, -y, r, Math.PI, 1.5 * Math.PI, false)
		.absarc(x, -y, r, 1.5 * Math.PI, 2 * Math.PI, false);
}

/** Flat rounded rectangle, texture coordinates 0-1. */
function roundedPlane(w: number, h: number, r: number): THREE.BufferGeometry {
	const g = new THREE.ShapeGeometry(roundedShape(w, h, r), 24);
	const { position, uv } = g.attributes;
	for (let i = 0; i < position.count; i++) uv.setXY(i, position.getX(i) / w + 0.5, position.getY(i) / h + 0.5);
	return g;
}

/** Rounded slab whose front face lies at z = 0. */
function slab(w: number, h: number, r: number, depth: number): THREE.BufferGeometry {
	const bevel = Math.min(0.012, depth / 3);
	const g = new THREE.ExtrudeGeometry(roundedShape(w - 2 * bevel, h - 2 * bevel, r), {
		depth: depth - 2 * bevel,
		bevelEnabled: true,
		bevelSize: bevel,
		bevelThickness: bevel,
		bevelSegments: 5,
		curveSegments: 20,
	});
	return g.translate(0, 0, -depth + bevel);
}

const metal = (color: number, roughness = 0.34) => new THREE.MeshStandardMaterial({ color, metalness: 0.9, roughness });
const matte = (color: number, roughness = 0.5) => new THREE.MeshStandardMaterial({ color, metalness: 0.1, roughness });

function buildScreen(w: number, h: number, r: number, texture: THREE.Texture, gloss: number): THREE.Group {
	const geometry = roundedPlane(w, h, r);
	const group = new THREE.Group();
	// The interface itself is unlit and not tone-mapped: its colours stay exactly as recorded.
	group.add(new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ map: texture, toneMapped: false })));
	if (gloss > 0) {
		// Glass adds a soft reflection that only appears at flat viewing angles.
		const glass = new THREE.Mesh(
			geometry,
			new THREE.ShaderMaterial({
				transparent: true,
				blending: THREE.AdditiveBlending,
				depthWrite: false,
				uniforms: { gloss: { value: gloss } },
				vertexShader: `varying vec3 n; varying vec3 e;
					void main() { vec4 w = modelMatrix * vec4(position, 1.0); n = mat3(modelMatrix) * normal; e = cameraPosition - w.xyz; gl_Position = projectionMatrix * viewMatrix * w; }`,
				fragmentShader: `uniform float gloss; varying vec3 n; varying vec3 e;
					void main() { vec3 q = normalize(n); vec3 v = normalize(e); float f = pow(1.0 - max(dot(q, v), 0.0), 5.0); vec3 r = reflect(-v, q); float s = r.x + r.y * 0.6;
					gl_FragColor = vec4(vec3(0.8, 0.87, 1.0) * gloss * f * smoothstep(0.1, 0.5, s) * smoothstep(1.1, 0.6, s), 1.0); }`,
			}),
		);
		glass.position.z = 0.002;
		group.add(glass);
	}
	return group;
}

/** Builds a device; its screen surface must match `screenPlane()` in src/stage-camera.ts. */
function buildDevice(p: Placement, texture: THREE.Texture, gloss: number): THREE.Group {
	const { width: w, height: h } = p;
	const d = DEVICES[p.frame];
	const root = new THREE.Group();
	const body = new THREE.Group();
	body.position.set(...d.hinge);
	body.rotation.x = deg(-d.lean);
	root.add(body);
	const cy = d.chin + h / 2;
	const put = (
		parent: THREE.Object3D,
		geometry: THREE.BufferGeometry,
		material: THREE.Material,
		x: number,
		y: number,
		z: number,
	) => {
		const mesh = new THREE.Mesh(geometry, material);
		mesh.position.set(x, y, z);
		parent.add(mesh);
		return mesh;
	};
	let radius = 0.04;
	if (p.frame === "laptop") {
		radius = 0.035;
		const alu = metal(0x9a9da6);
		const bw = w + 0.2;
		put(body, slab(bw, h + 0.24, 0.09, 0.05), alu, 0, h / 2 + 0.12, -0.006);
		put(body, roundedPlane(bw - 0.03, h + 0.21, 0.075), matte(0x08090c, 0.4), 0, h / 2 + 0.12, -0.003);
		const base = put(root, slab(bw, d.depth, 0.11, 0.08), alu, 0, 0.08, d.depth / 2);
		base.rotation.x = -Math.PI / 2;
		const key = 0.172;
		const columns = Math.max(4, Math.floor((w - 0.4) / key));
		put(
			root,
			new RoundedBoxGeometry(columns * key + 0.05, 0.012, 5 * key + 0.05, 3, 0.005),
			matte(0x08090c),
			0,
			0.078,
			0.72,
		);
		const keys = new THREE.InstancedMesh(
			new RoundedBoxGeometry(key - 0.016, 0.014, key - 0.03, 2, 0.006),
			matte(0x1b1d24, 0.6),
			columns * 5,
		);
		const m = new THREE.Matrix4();
		for (let i = 0; i < columns * 5; i++) {
			keys.setMatrixAt(
				i,
				m.makeTranslation(((i % columns) - (columns - 1) / 2) * key, 0.088, 0.72 + (Math.floor(i / columns) - 2) * key),
			);
		}
		root.add(keys);
		put(root, new RoundedBoxGeometry(w * 0.36, 0.006, 0.72, 3, 0.003), metal(0x8b8e97, 0.42), 0, 0.08, 1.7);
	} else if (p.frame === "phone") {
		const rim = 2 * d.bezel;
		radius = Math.min(w, h) * 0.13;
		put(body, slab(w + rim, h + rim, radius + d.bezel, 0.075), metal(0x3a3d48, 0.28), 0, cy, -0.004);
		put(body, roundedPlane(w + rim * 0.7, h + rim * 0.7, radius + d.bezel * 0.7), matte(0x050608, 0.35), 0, cy, -0.002);
	} else {
		put(body, slab(w + 2 * d.bezel, h + 2 * d.bezel, radius + d.bezel, 0.04), metal(0x2a2d38, 0.4), 0, cy, -0.004);
	}
	const screen = buildScreen(w, h, radius, texture, gloss);
	screen.position.set(0, cy, 0);
	body.add(screen);
	root.position.set(...p.position);
	root.rotation.y = deg(p.yaw);
	root.scale.setScalar(p.scale);
	return root;
}

// --- Studio ----------------------------------------------------------------------------------------

interface Studio {
	top: THREE.Color;
	horizon: THREE.Color;
	bottom: THREE.Color;
	floor: THREE.Color;
	shadow: number;
	light: number;
}

function studioFor(background: string): Studio {
	if (background === "dark") {
		return {
			top: new THREE.Color(0x0b0d1a),
			horizon: new THREE.Color(0x232848),
			bottom: new THREE.Color(0x0a0c18),
			floor: new THREE.Color(0x12152a),
			shadow: 0.9,
			light: 0.55,
		};
	}
	const c = new THREE.Color(background === "light" ? 0xe9ebf2 : background);
	const { l } = c.getHSL({ h: 0, s: 0, l: 0 });
	const mix = (to: number, t: number) => c.clone().lerp(new THREE.Color(to), t);
	return {
		top: mix(0x000000, 0.16),
		horizon: mix(0xffffff, 0.35),
		bottom: mix(0x000000, 0.12),
		floor: mix(0x000000, 0.06),
		shadow: 0.35 + 0.5 * (1 - l),
		light: 0.55 + 0.6 * l,
	};
}

function backdrop(s: Studio): THREE.Texture {
	const canvas = document.createElement("canvas");
	canvas.width = 16;
	canvas.height = 512;
	const ctx = canvas.getContext("2d") as CanvasRenderingContext2D;
	const g = ctx.createLinearGradient(0, 0, 0, 512);
	g.addColorStop(0, `#${s.top.getHexString()}`);
	g.addColorStop(0.52, `#${s.horizon.getHexString()}`);
	g.addColorStop(1, `#${s.bottom.getHexString()}`);
	ctx.fillStyle = g;
	ctx.fillRect(0, 0, 16, 512);
	const t = new THREE.CanvasTexture(canvas);
	t.colorSpace = THREE.SRGBColorSpace;
	return t;
}

function softShadow(): THREE.Texture {
	const canvas = document.createElement("canvas");
	canvas.width = canvas.height = 256;
	const ctx = canvas.getContext("2d") as CanvasRenderingContext2D;
	const g = ctx.createRadialGradient(128, 128, 8, 128, 128, 128);
	g.addColorStop(0, "rgba(0,0,0,0.75)");
	g.addColorStop(0.55, "rgba(0,0,0,0.38)");
	g.addColorStop(1, "rgba(0,0,0,0)");
	ctx.fillStyle = g;
	ctx.fillRect(0, 0, 256, 256);
	return new THREE.CanvasTexture(canvas);
}

/** Full-frame quad drawn behind or in front of the scene. */
function quad(map: THREE.Texture, transparent = false) {
	const material = new THREE.MeshBasicMaterial({
		map,
		transparent,
		toneMapped: false,
		depthTest: false,
		depthWrite: false,
	});
	const scene = new THREE.Scene();
	scene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material));
	return scene;
}

// --- Overlays --------------------------------------------------------------------------------------

/** Captions, keycaps and watermark, redrawn only when they change. */
class Overlays {
	readonly scene: THREE.Scene;
	visible = false;
	private readonly canvas = document.createElement("canvas");
	private readonly ctx: CanvasRenderingContext2D;
	private readonly texture: THREE.CanvasTexture;
	private shown = "";
	private readonly regions: AnnotationRegion[];

	constructor(regions: AnnotationRegion[], width: number, height: number) {
		this.regions = regions;
		this.canvas.width = width;
		this.canvas.height = height;
		this.ctx = this.canvas.getContext("2d") as CanvasRenderingContext2D;
		this.texture = new THREE.CanvasTexture(this.canvas);
		this.texture.colorSpace = THREE.SRGBColorSpace;
		this.texture.generateMipmaps = false;
		this.texture.minFilter = THREE.LinearFilter;
		this.scene = quad(this.texture, true);
	}

	async update(ms: number) {
		const active = this.regions.filter((r) => ms >= r.startMs && ms < r.endMs);
		this.visible = active.length > 0;
		const animated = active.some((r) => r.type === "text" && (r.style.textAnimation ?? "none") !== "none");
		const key = active.map((r) => `${r.id}@${r.startMs}`).join();
		if (!this.visible || (key === this.shown && !animated)) return;
		this.shown = key;
		const { width, height } = this.canvas;
		this.ctx.clearRect(0, 0, width, height);
		await renderAnnotations(this.ctx, active, width, height, ms, height / 720);
		this.texture.needsUpdate = true;
	}
}

// --- Encoding --------------------------------------------------------------------------------------

/** Collects RGBA frames into an H.264 MP4. */
class Mp4Writer {
	private readonly muxer: VideoMuxer;
	private readonly encoder: VideoEncoder;
	private readonly writes: Promise<void>[] = [];
	private error: unknown = null;
	private readonly flipped: Uint8Array;
	private index = 0;
	private readonly width: number;
	private readonly height: number;
	private readonly fps: number;

	constructor(width: number, height: number, fps: number) {
		this.width = width;
		this.height = height;
		this.fps = fps;
		const codec = "avc1.640033";
		const bitrate = Math.round(Math.max(1e6, Math.min(50e6, width * height * fps * 0.25)));
		this.muxer = new VideoMuxer({ width, height, frameRate: fps, bitrate, codec });
		this.encoder = new VideoEncoder({
			output: (chunk, meta) => {
				this.writes.push(this.muxer.addVideoChunk(chunk, meta));
			},
			error: (e) => {
				this.error = e;
			},
		});
		this.encoder.configure({
			codec,
			width,
			height,
			bitrate,
			framerate: fps,
			latencyMode: "quality",
			bitrateMode: "variable",
		});
		this.flipped = new Uint8Array(width * height * 4);
	}

	start() {
		return this.muxer.initialize();
	}

	/** `pixels`: bottom-up RGBA, as WebGL returns them. */
	async add(pixels: Uint8Array) {
		const row = this.width * 4;
		for (let y = 0; y < this.height; y++)
			this.flipped.set(pixels.subarray(y * row, (y + 1) * row), (this.height - 1 - y) * row);
		const frame = new VideoFrame(this.flipped, {
			format: "RGBA",
			codedWidth: this.width,
			codedHeight: this.height,
			timestamp: Math.round((this.index * 1e6) / this.fps),
			duration: Math.round(1e6 / this.fps),
			colorSpace: { primaries: "bt709", transfer: "iec61966-2-1", matrix: "rgb", fullRange: true },
		});
		this.encoder.encode(frame, { keyFrame: this.index % 150 === 0 });
		frame.close();
		this.index++;
		while (this.encoder.encodeQueueSize > 24 && !this.error) await new Promise((r) => setTimeout(r, 2));
		if (this.error) throw this.error;
	}

	async finish(): Promise<Blob> {
		await this.encoder.flush();
		if (this.error) throw this.error;
		await Promise.all(this.writes);
		return this.muxer.finalize();
	}

	close() {
		if (this.encoder.state !== "closed") this.encoder.close();
	}
}

// --- Stage -----------------------------------------------------------------------------------------

export async function renderStage({ plan, urls, software }: StageRequest) {
	const t0 = performance.now();
	const { width, height, fps } = plan;
	const studio = studioFor(plan.background);
	const renderer = new THREE.WebGLRenderer({ antialias: !software });
	renderer.setPixelRatio(1);
	renderer.setSize(width, height, false);
	renderer.toneMapping = THREE.ACESFilmicToneMapping;
	renderer.autoClear = false;
	const gl = renderer.getContext();

	const scene = new THREE.Scene();
	scene.environment = new THREE.PMREMGenerator(renderer).fromScene(new RoomEnvironment(), 0.04).texture;
	scene.environmentIntensity = studio.light;
	const key = new THREE.DirectionalLight(0xdde3ff, 1.6);
	key.position.set(-3, 5, 4);
	scene.add(key);

	const contents: { screen: PlannedScreen; content: ScreenContent }[] = [];
	const writer = new Mp4Writer(width, height, fps);
	try {
		const platform = /linux/i.test(navigator.platform) && !directCopyWorks() ? "linux" : "other";
		console.log(`[demoreel] frame copy: ${platform === "linux" ? "through the CPU" : "direct"}`);
		const world = new THREE.Group();
		for (const screen of plan.screens) {
			// The plan oversamples the content for sharpness; software rendering can't afford that.
			const even = (v: number) => Math.max(2, Math.round((v * 0.6) / 2) * 2);
			const size = software
				? { width: even(screen.content.width), height: even(screen.content.height) }
				: screen.content;
			const content = await loadContent({ ...screen, content: size }, urls[screen.id], fps, platform);
			contents.push({ screen, content });
			const t = content.texture;
			t.colorSpace = THREE.SRGBColorSpace;
			t.generateMipmaps = true;
			t.minFilter = THREE.LinearMipmapLinearFilter;
			t.anisotropy = software ? 1 : renderer.capabilities.getMaxAnisotropy();
			world.add(buildDevice(screen.placement, t, screen.gloss));
		}

		// Floor: the mirrored devices, veiled by a translucent disc that fades into the backdrop.
		if (plan.reflection > 0) {
			const mirror = new THREE.Group();
			mirror.scale.y = -1;
			mirror.add(world.clone(true));
			scene.add(mirror);
		}
		const radius = 16;
		const floor = new THREE.Mesh(
			new THREE.CircleGeometry(radius, 64),
			new THREE.ShaderMaterial({
				transparent: true,
				depthWrite: false,
				uniforms: { color: { value: studio.floor }, veil: { value: 1 - plan.reflection } },
				vertexShader:
					"varying vec2 p; void main() { p = position.xy; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }",
				fragmentShader: `uniform vec3 color; uniform float veil; varying vec2 p;
					void main() { gl_FragColor = vec4(color, veil * (1.0 - smoothstep(0.3, 1.0, length(p) / ${radius.toFixed(1)}))); \n#include <colorspace_fragment>\n }`,
			}),
		);
		floor.rotation.x = -Math.PI / 2;
		floor.renderOrder = 1;
		scene.add(floor);
		const shadowMap = softShadow();
		for (const { screen } of contents) {
			const p = screen.placement;
			const depth = DEVICES[p.frame].depth;
			const shadow = new THREE.Mesh(
				new THREE.PlaneGeometry((p.width + 0.2) * 1.45 * p.scale, (depth ? depth * 1.5 : 0.55) * p.scale),
				new THREE.MeshBasicMaterial({
					map: shadowMap,
					transparent: true,
					opacity: studio.shadow * (depth ? 1 : 0.6),
					depthWrite: false,
					toneMapped: false,
				}),
			);
			const holder = new THREE.Group();
			shadow.rotation.x = -Math.PI / 2;
			shadow.position.set(0, 0.003, (depth / 2) * p.scale);
			shadow.renderOrder = 2;
			holder.add(shadow);
			holder.position.set(...p.position);
			holder.rotation.y = deg(p.yaw);
			scene.add(holder);
		}
		world.traverse((o) => {
			o.renderOrder = 3;
		});
		scene.add(world);

		const behind = quad(backdrop(studio));
		const flat = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
		const camera = new THREE.PerspectiveCamera(FOV, width / height, 0.05, 80);
		const overlays = new Overlays(plan.overlays as AnnotationRegion[], width, height);
		const pixels = new Uint8Array(width * height * 4);
		await writer.start();

		let reported = -1;
		for (let f = 0; f < plan.frames; f++) {
			const ms = (f * 1000) / fps;
			// Until a recording starts, its first frame is on the screen; afterwards its last one.
			await Promise.all(contents.map(({ screen, content }) => (ms > screen.startMs ? content.next() : undefined)));
			await overlays.update(ms);
			const [x, y, z, tx, ty, tz] = plan.camera[f];
			camera.position.set(x, y, z);
			camera.lookAt(tx, ty, tz);
			renderer.clear();
			renderer.render(behind, flat);
			renderer.render(scene, camera);
			if (overlays.visible) renderer.render(overlays.scene, flat);
			gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
			await writer.add(pixels);
			const pct = Math.floor(((f + 1) / plan.frames) * 100);
			if (pct !== reported) console.log(`[demoreel] progress ${(reported = pct)}`);
		}
		const blob = await writer.finish();
		const res = await fetch("/__demoreel/output", { method: "POST", body: blob });
		if (!res.ok) throw new Error(`upload failed: ${res.status}`);
		return { bytes: blob.size, renderMs: Math.round(performance.now() - t0) };
	} finally {
		writer.close();
		for (const { content } of contents) content.close();
		renderer.dispose();
	}
}
