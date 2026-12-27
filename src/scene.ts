/**
 * Scenario API on top of Playwright. Every method drives the real page and records what happened
 * (cursor samples on the recording clock, action boxes) so zoom regions and the cursor overlay can
 * be derived afterwards.
 */
import fs from "node:fs";
import path from "node:path";
import type { ElementHandle, Frame, Locator, Page, Request } from "playwright";
import { easeAimed, makePath, mulberry32, type Point, sleep, travelDuration } from "./motion.ts";
import type {
	ActionRecord,
	ArrowAnnotation,
	ArrowDirection,
	BlurAnnotation,
	Box,
	Caption,
	CaptionAnimation,
	CursorSample,
	Depth,
	ImageAnnotation,
	Viewport,
	VoiceCue,
	ZoomHint,
} from "./types.ts";
import {
	chunkVoiceCaptions,
	createVoiceSynthesizer,
	DEFAULT_VOICE_GAP_MS,
	DEFAULT_VOICE_PAD_MS,
	findWordTiming,
	type SayDeliveryOptions,
	type VoiceConfig,
	type VoiceSynthesizer,
} from "./voice.ts";

/** Minimal recording clock (satisfied by ScreencastRecorder and dry-run clocks). */
export interface SceneClock {
	now(): number;
}

/** Accessibility-first target spec mapped to Playwright's `getBy*` / `locator` methods. */
export type TargetSpec =
	| { role: Parameters<Page["getByRole"]>[0]; name?: string | RegExp; exact?: boolean; nth?: number }
	| { label: string | RegExp; exact?: boolean; nth?: number }
	| { placeholder: string | RegExp; exact?: boolean; nth?: number }
	| { text: string | RegExp; exact?: boolean; nth?: number }
	| { testId: string | RegExp; nth?: number }
	| { css: string; nth?: number };

/** A CSS/Playwright selector string, a Playwright Locator, or a structured TargetSpec. */
export type Target = string | Locator | TargetSpec;

function isLocator(target: unknown): target is Locator {
	return typeof target === "object" && target !== null && typeof (target as Locator).filter === "function";
}

function isPoint(target: Target | Point): target is Point {
	return (
		typeof target === "object" &&
		target !== null &&
		!isLocator(target) &&
		"x" in target &&
		"y" in target &&
		typeof target.x === "number" &&
		typeof target.y === "number"
	);
}

function isScrollDelta(target: Target | { by: number }): target is { by: number } {
	return (
		typeof target === "object" &&
		target !== null &&
		!isLocator(target) &&
		"by" in target &&
		typeof target.by === "number"
	);
}

function formatMatch(v: string | RegExp): string {
	return typeof v === "string" ? JSON.stringify(v) : String(v);
}

/**
 * Resolves a Target to a Playwright Locator filtered to visible matches.
 * Uses `.nth(nth)` when `nth` is specified on a TargetSpec, otherwise `.first()`.
 */
export function resolveTarget(page: Page, target: Target): Locator {
	if (typeof target === "string") {
		return page.locator(target).filter({ visible: true }).first();
	}
	if (isLocator(target)) {
		return target.filter({ visible: true }).first();
	}
	let loc: Locator;
	if ("role" in target) {
		const opts: { name?: string | RegExp; exact?: boolean } = {};
		if (target.name !== undefined) opts.name = target.name;
		if (target.exact !== undefined) opts.exact = target.exact;
		loc = Object.keys(opts).length > 0 ? page.getByRole(target.role, opts) : page.getByRole(target.role);
	} else if ("label" in target) {
		loc =
			target.exact !== undefined
				? page.getByLabel(target.label, { exact: target.exact })
				: page.getByLabel(target.label);
	} else if ("placeholder" in target) {
		loc =
			target.exact !== undefined
				? page.getByPlaceholder(target.placeholder, { exact: target.exact })
				: page.getByPlaceholder(target.placeholder);
	} else if ("text" in target) {
		loc =
			target.exact !== undefined ? page.getByText(target.text, { exact: target.exact }) : page.getByText(target.text);
	} else if ("testId" in target) {
		loc = page.getByTestId(target.testId);
	} else {
		loc = page.locator(target.css);
	}
	const visible = loc.filter({ visible: true });
	return target.nth !== undefined ? visible.nth(target.nth) : visible.first();
}

/** Readable default label for a Target, used in timeline.json, marks.json and error messages. */
export function describeTarget(target: Target): string {
	if (typeof target === "string") return target;
	if (isLocator(target)) return String(target);
	let base: string;
	if ("role" in target) {
		base = target.name !== undefined ? `${target.role} ${formatMatch(target.name)}` : target.role;
	} else if ("label" in target) {
		base = `label ${formatMatch(target.label)}`;
	} else if ("placeholder" in target) {
		base = `placeholder ${formatMatch(target.placeholder)}`;
	} else if ("text" in target) {
		base = `text ${formatMatch(target.text)}`;
	} else if ("testId" in target) {
		base = `testId ${formatMatch(target.testId)}`;
	} else {
		base = `css ${target.css}`;
	}
	return target.nth !== undefined ? `${base} [${target.nth}]` : base;
}

/** Attribute that marks a zoom anchor: actions inside it zoom onto the anchor's box. */
export const ZOOM_ATTRIBUTE = "data-demoreel-zoom";

export interface PacingOptions {
	/** Global speed multiplier (2 = twice as fast). */
	speed: number;
	/** Pause before each action ("reading / aiming" time). */
	beforeAction: number;
	/** Pause after a click. */
	afterClick: number;
	/** Pause after typing finished. */
	afterType: number;
	/** Mean per-character typing delay. */
	typeDelay: number;
	/** Time the cursor rests on a target before clicking. */
	aimDwell: number;
}

export const DEFAULT_PACING: PacingOptions = {
	speed: 1,
	beforeAction: 160,
	afterClick: 360,
	afterType: 450,
	typeDelay: 42,
	aimDwell: 95,
};

export interface ActionOptions {
	/** Zoom onto the target (click/type default true, hover default false). */
	zoom?: boolean | ZoomHint;
	/** Shown in timeline.json / marks.json (default: derived from the target). */
	label?: string;
	/** Wait for a navigation started by this click. */
	navigates?: boolean;
}

export interface TypeOptions extends ActionOptions {
	/** Empty the field first. */
	clear?: boolean;
	/**
	 * Keep the text out of `timeline.json`. Default: for password fields (also with "show password") and one-time codes.
	 * The video shows whatever the page shows.
	 */
	secret?: boolean;
}

/** What `timeline.json` has in place of a secret: not even its length. */
const HIDDEN_TEXT = "••••••••";

export interface ZoomOptions {
	/** Zoom depth 1-6 (1.25x, 1.5x, 1.8x, 2.2x, 3.5x, 5x); default: derived from the element size. */
	depth?: Depth;
	/** Context around the element as a factor of its size (default 1). */
	context?: number;
	/** How long to stay zoomed (ms, default 2500). */
	duration?: number;
	/** Block until the zoom ends (default false: following actions run while zoomed). */
	wait?: boolean;
	label?: string;
}

export interface ClickRippleOptions {
	/** Ring stroke colour (default "rgba(96, 165, 250, 0.9)"). */
	color?: string;
	/** Base ring diameter in px before expansion (default 36). */
	size?: number;
	/** Ripple animation duration in ms (default 380). */
	durationMs?: number;
}

export interface HighlightOptions {
	/** How long the highlight stays (ms, default 1800). */
	duration?: number;
	/** Outline colour (default #ffcc00). */
	color?: string;
	/** Space between element and outline (px, default 6). */
	padding?: number;
	/** Spotlight backdrop dim outside the element (`true` => 0.55 opacity, or a 0-1 alpha). */
	dim?: boolean | number;
	/** Optional short callout badge floating next to the highlighted element. */
	badge?: string;
	/** Also zoom onto the element while highlighted (default false). */
	zoom?: boolean | ZoomHint;
	/** Block until the highlight is gone (default false). */
	wait?: boolean;
	label?: string;
}

export interface BlurOptions {
	/** How long the blur stays active (ms, or `"end"` to blur until the end of the video; default `"end"`). */
	duration?: number | "end";
	/** `"blur"` (Gaussian, default) or `"mosaic"` (pixelated blocks). */
	type?: "blur" | "mosaic";
	/** `"rectangle"` (default) or `"oval"`. */
	shape?: "rectangle" | "oval";
	/** Blur tint (`"black"` default, or `"white"`). */
	color?: "black" | "white";
	/** Blur intensity (`2..40`, default `14`). */
	intensity?: number;
	/** Mosaic block size (`4..48`, default `12`, used when `type: "mosaic"`). */
	blockSize?: number;
	/** Extra px padding around a DOM target box (default `4`). */
	padding?: number;
	/**
	 * `"auto"` (default): CSS `filter: blur(...)` on DOM elements for Gaussian blur (stays locked
	 * through scrolling & camera zooms), OpenScreen post-process overlay for `"mosaic"` or stage rects.
	 * Pass `"dom"` or `"overlay"` to force one explicitly.
	 */
	mode?: "auto" | "dom" | "overlay";
	/** Block until `duration` elapses (ignored when `duration === "end"`, default `false`). */
	wait?: boolean;
	label?: string;
}

export interface ArrowOptions {
	/** Direction the arrow points (default `"down-right"`). */
	direction?: ArrowDirection;
	/** Stroke colour (default `"#ffcc00"`). */
	color?: string;
	/** Stroke thickness in px (default `4`). */
	strokeWidth?: number;
	/** Arrow box size in percent of canvas width/height (default `9`). */
	size?: number;
	/** How long the arrow stays visible (ms, default `2200`). */
	duration?: number;
	/** Block until the arrow disappears (default `false`). */
	wait?: boolean;
	label?: string;
}

export interface ImageOptions {
	/** Stage-percent left coordinate (`0..100`, default `68`). */
	x?: number;
	/** Stage-percent top coordinate (`0..100`, default `10`). */
	y?: number;
	/** Stage-percent width (`1..100`, default `26`). */
	width?: number;
	/** Stage-percent height (`1..100`, default `26`). */
	height?: number;
	/** Duration in ms, or `"end"` to remain until the end of the recording (default `2600`). */
	duration?: number | "end";
	/** Block until `duration` elapses (default `false`). */
	wait?: boolean;
	label?: string;
}

export interface PressOptions {
	label?: string;
	/** Show a keycap HUD overlay for this key press (overrides `look.showKeys`). */
	show?: boolean;
	/** How long the keycap HUD stays visible (ms). */
	duration?: number;
}

export interface SayOptions extends SayDeliveryOptions {
	/** Wait for the cue to finish speaking before returning (default `true`; always awaited when a callback `fn` is passed). */
	wait?: boolean;
	/** Extra hold after speech finishes (ms, overrides `voice.padMs`, default `220`). */
	padMs?: number;
	/** Minimum breath gap after any previous cue finishes (ms, overrides `voice.gapMs`, default `250`). */
	gapMs?: number;
	/** Override caption mode for this cue (`"vtt" | "burned" | "off"`). */
	captions?: "vtt" | "burned" | "off";
	/** Shown in timeline.json / marks.json (default: truncated spoken text). */
	label?: string;
}

/** The target is below a sticky or fixed bar of the page: scrolling it to the middle helps. */
class BelowBarError extends Error {}

/** How long a disabled or covered target may take to become usable. */
const ACTIONABLE_TIMEOUT_MS = 3000;

export interface VoiceCueHandle {
	readonly cue: VoiceCue;
	/** Waits until this cue's speech (+ padMs) has finished. */
	done(): Promise<void>;
	/**
	 * Waits until the narrator reaches `word` (case-insensitive word match, optionally shifted by
	 * `offsetMs`, e.g. `-150` to begin moving the cursor just before the word is spoken).
	 * Returns immediately if the clock is already past that timestamp or during dry-runs.
	 */
	at(word: string | RegExp, offsetMs?: number): Promise<void>;
}

interface Inspected {
	box: Box;
	/** The part to aim at: the largest visible piece of a wrapped or cut-off element (default: the box). */
	aim?: Box;
	kind: CursorKind;
	/** Whether all of the element can be seen (not cut off by a scroller, a frame or the window). */
	inView?: boolean;
	/** Whether any part of the element is visible (not completely clipped by a scroller, frame or window). */
	visible?: boolean;
	/** Box of the closest `data-demoreel-zoom` ancestor (incl. the element itself). */
	anchor?: { box: Box; value: string };
}

/** Applies a `data-demoreel-zoom` value to an action's zoom setting. */
export function applyZoomAnchor(zoom: boolean | ZoomHint, anchor: { value: string } | undefined): boolean | ZoomHint {
	if (!anchor) return zoom;
	const v = anchor.value.trim().toLowerCase();
	if (v === "off" || v === "none" || v === "false") return false;
	if (zoom === false) return false;
	const depth = /^[1-6]$/.test(v) ? (Number(v) as Depth) : undefined;
	if (!depth) return zoom;
	return { ...(typeof zoom === "object" ? zoom : {}), depth };
}

type CursorKind = NonNullable<CursorSample["cursorType"]>;

/** An SVG filter that draws `blockSize` px blocks: the content is blurred first, so no detail of it is left. */
function mosaicFilter(id: string, blockSize: number): string {
	const half = Math.max(2, Math.floor(blockSize / 2));
	const dot = Math.max(1, Math.floor(half / 2));
	return `<filter id="${id}" x="-10%" y="-10%" width="120%" height="120%"><feGaussianBlur stdDeviation="${Math.max(2, Math.round(blockSize / 4))}" result="blurred"/><feFlood x="${dot}" y="${dot}" width="2" height="2"/><feComposite width="${blockSize}" height="${blockSize}"/><feTile result="grid"/><feComposite in="blurred" in2="grid" operator="in"/><feMorphology operator="dilate" radius="${half}"/></filter>`;
}

/**
 * Runs in the page: hides one element with inline styles. Set by script, they also work with a strict
 * Content-Security-Policy, in a shadow root and against `!important` rules of the page.
 */
function hideElement(
	el: Element,
	o: { filterCss: string; filterId: string; filterSvg: string | null; restoreAfterMs: number | null },
): { inDocument: boolean } {
	const h = el as HTMLElement;
	const root = el.getRootNode() as Document | ShadowRoot;
	if (o.filterSvg && !root.getElementById(o.filterId)) {
		const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
		svg.style.cssText = "position:fixed;width:0;height:0;pointer-events:none;overflow:hidden";
		svg.innerHTML = o.filterSvg;
		// url(#id) is looked up in the element's own tree.
		(root === document ? (document.body ?? document.documentElement) : root).appendChild(svg);
	}
	const before = (["filter", "user-select"] as const).map(
		(name) => [name, h.style.getPropertyValue(name), h.style.getPropertyPriority(name)] as const,
	);
	h.setAttribute("data-demoreel-blur", "");
	// On top of the element's own filter, as computed: with `none`, `inherit` or a variable the list would be invalid.
	const own = before[0]![1] ? getComputedStyle(h).filter : "none";
	h.style.setProperty("filter", own === "none" ? o.filterCss : `${own} ${o.filterCss}`, "important");
	h.style.setProperty("user-select", "none", "important");
	if (o.restoreAfterMs !== null) {
		setTimeout(() => {
			for (const [name, value, priority] of before) h.style.setProperty(name, value, priority);
			h.removeAttribute("data-demoreel-blur");
		}, o.restoreAfterMs);
	}
	return { inDocument: root === document };
}

/**
 * Runs in the page, on later pages before their first script: a rule for redacted selectors. Twice, because a
 * Content-Security-Policy without `'unsafe-inline'` refuses `<style>` elements, and a page may replace the adopted sheets.
 */
export function addRedactRule(o: {
	id: string;
	css: string;
	filterSvg?: string | null;
	expiresAt?: number | null;
}): void {
	const left = o.expiresAt == null ? null : o.expiresAt - Date.now();
	if (left !== null && left <= 0) return;
	const sheet = new CSSStyleSheet();
	sheet.replaceSync(o.css);
	document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
	const add = () => {
		if (!document.documentElement || document.getElementById(o.id)) return;
		const style = document.createElement("style");
		style.id = o.id;
		style.textContent = o.css;
		(document.head ?? document.documentElement).appendChild(style);
		if (!o.filterSvg) return;
		const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
		svg.style.cssText = "position:fixed;width:0;height:0;pointer-events:none;overflow:hidden";
		svg.innerHTML = o.filterSvg;
		(document.body ?? document.documentElement).appendChild(svg);
	};
	add();
	if (!document.getElementById(o.id)) {
		// As soon as there is an <html>, before anything of the page is drawn.
		new MutationObserver((_, observer) => {
			if (!document.documentElement) return; // only the doctype or a comment so far
			add();
			observer.disconnect();
		}).observe(document, { childList: true });
	}
	document.addEventListener("DOMContentLoaded", add, { once: true });
	// An inline `filter: none !important` beats every rule: replace it.
	const rule = sheet.cssRules[0] as CSSStyleRule | undefined;
	const replaced = new Map<HTMLElement, string>();
	const force = () => {
		if (!rule) return;
		for (const el of document.querySelectorAll<HTMLElement>(rule.selectorText)) {
			const inline = el.style.getPropertyValue("filter");
			if (el.style.getPropertyPriority("filter") !== "important" || inline.includes(rule.style.filter)) continue;
			replaced.set(el, inline);
			el.style.setProperty("filter", rule.style.filter, "important");
		}
	};
	force();
	const inlineStyles = new MutationObserver(force);
	inlineStyles.observe(document, { subtree: true, childList: true, attributes: true });
	if (left !== null) {
		setTimeout(() => {
			document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => s !== sheet);
			document.getElementById(o.id)?.remove();
			inlineStyles.disconnect();
			for (const [el, inline] of replaced) el.style.setProperty("filter", inline, "important");
		}, left);
	}
}

/** Runs in the page: whether typing into `el`, or into the field that a click on it focused, enters a password or code. */
function isSecretField(el: Element): boolean {
	let active = el.ownerDocument.activeElement;
	while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
	return [el, active].some((field) => {
		if (!field) return false;
		const masked = getComputedStyle(field).getPropertyValue("-webkit-text-security");
		return (
			(field as HTMLInputElement).type === "password" ||
			/\b(current-password|new-password|one-time-code)\b/.test(field.getAttribute("autocomplete") ?? "") ||
			(masked !== "" && masked !== "none")
		);
	});
}

export class Scene {
	readonly samples: CursorSample[] = [];
	readonly actions: ActionRecord[] = [];
	readonly captions: Caption[] = [];
	readonly blurs: BlurAnnotation[] = [];
	readonly arrows: ArrowAnnotation[] = [];
	readonly images: ImageAnnotation[] = [];
	readonly voiceCues: VoiceCue[] = [];
	private cursor: Point;
	private cursorKind: CursorKind = "arrow";
	private cursorBox: Box | null = null;
	private rand: () => number;
	private recorder: SceneClock | null = null;
	private startRecording: () => Promise<SceneClock>;
	private fast: boolean;
	private clickRipple: Required<ClickRippleOptions> | null;
	private voiceConfig: VoiceConfig;
	private voiceSynthesizer: VoiceSynthesizer | null;
	private voiceOutDir: string | null;
	private lastVoiceEndMs = 0;
	private redactSeq = 0;
	private ephemeralBlurs: Array<{ blur: BlurAnnotation; action: ActionRecord; label: string }> = [];
	private blurNavHooked = false;
	pacing: PacingOptions;
	/** The underlying Playwright page, for anything the Scene API does not cover. */
	readonly page: Page;
	readonly viewport: Viewport;

	constructor(
		page: Page,
		viewport: Viewport,
		startRecording: () => Promise<SceneClock>,
		opts: {
			seed?: number;
			pacing?: Partial<PacingOptions>;
			clickRipple?: boolean | ClickRippleOptions;
			voice?: VoiceConfig;
			voiceSynthesizer?: VoiceSynthesizer;
			voiceOutDir?: string;
			fast?: boolean;
		} = {},
	) {
		this.page = page;
		this.viewport = viewport;
		this.startRecording = startRecording;
		this.fast = Boolean(opts.fast);
		this.rand = mulberry32(opts.seed ?? 42);
		this.pacing = { ...DEFAULT_PACING, ...opts.pacing };
		this.cursor = { x: viewport.width * 0.62, y: viewport.height * 0.72 };
		this.voiceConfig = opts.voice ?? {};
		this.voiceSynthesizer = opts.voiceSynthesizer ?? null;
		this.voiceOutDir = opts.voiceOutDir ?? null;
		this.clickRipple = opts.clickRipple
			? {
					color:
						(typeof opts.clickRipple === "object" ? opts.clickRipple.color : undefined) ?? "rgba(96, 165, 250, 0.9)",
					size: (typeof opts.clickRipple === "object" ? opts.clickRipple.size : undefined) ?? 36,
					durationMs: (typeof opts.clickRipple === "object" ? opts.clickRipple.durationMs : undefined) ?? 380,
				}
			: null;
	}

	// ---- clock / telemetry -------------------------------------------------------------------

	private async ensureRecording() {
		if (!this.recorder) {
			this.recorder = await this.startRecording();
			this.sample("move");
		}
	}

	/** Current time on the recording clock (ms since the first frame; 0 before recording). */
	now() {
		return this.recorder ? this.recorder.now() : 0;
	}

	private sample(interactionType: CursorSample["interactionType"] = "move") {
		if (!this.recorder) return;
		this.samples.push({
			timeMs: Math.max(0, this.now()),
			cx: this.cursor.x / this.viewport.width,
			cy: this.cursor.y / this.viewport.height,
			cursorType: this.cursorKind,
			interactionType,
			visible: true,
		});
	}

	private ms(v: number) {
		return this.fast ? 0 : v / this.pacing.speed;
	}

	// ---- helpers ------------------------------------------------------------------------------

	private locate(target: Target): Locator {
		// Prefer the first *visible* match (docs sites often duplicate nav for mobile drawers).
		return resolveTarget(this.page, target);
	}

	private async inspect(loc: Locator, target?: Target): Promise<Inspected & { aim: Box }> {
		try {
			await loc.waitFor({ state: "visible", timeout: 10_000 });
		} catch (e) {
			const name = target !== undefined ? describeTarget(target) : String(loc);
			throw new Error(`target not visible on ${this.page.url()}: ${name} (${(e as Error).message.split("\n")[0]})`, {
				cause: e,
			});
		}
		const info = (await loc.evaluate(async (el, attr) => {
			const r = el.getBoundingClientRect();
			const anchorEl = el.closest(`[${attr}]`);
			const ar = anchorEl?.getBoundingClientRect();
			const cursor = getComputedStyle(el).cursor;
			const tag = el.tagName.toLowerCase();
			const editable =
				tag === "textarea" ||
				(tag === "input" && !/^(button|submit|checkbox|radio|range)$/i.test((el as HTMLInputElement).type)) ||
				(el as HTMLElement).isContentEditable;
			const clickable =
				tag === "a" ||
				tag === "button" ||
				el.getAttribute("role") === "button" ||
				tag === "summary" ||
				tag === "select" ||
				tag === "label";
			// The browser's own answer: knows scrollers, frames, fixed elements and overflow that belongs to the viewport.
			const { boundingClientRect: b, intersectionRect: v } = await new Promise<IntersectionObserverEntry>((resolve) => {
				const io = new IntersectionObserver(([entry]) => {
					io.disconnect();
					resolve(entry!);
				});
				io.observe(el);
			});
			const visible = v.width > 0 && v.height > 0;
			const inView = visible && Math.abs(v.width - b.width) <= 1 && Math.abs(v.height - b.height) <= 1;
			// The centre of the box can be outside of the element: a link over two lines has one rect per line, and an
			// ellipsis cuts off the rest of a long name.
			const pieces = [...el.getClientRects()].map((c) => {
				const x = Math.max(c.left, v.left);
				const y = Math.max(c.top, v.top);
				return {
					x,
					y,
					width: Math.max(0, Math.min(c.right, v.right) - x),
					height: Math.max(0, Math.min(c.bottom, v.bottom) - y),
				};
			});
			const area = (c: { width: number; height: number }) => c.width * c.height;
			const aim = pieces.reduce((best, c) => (area(c) > area(best) ? c : best), { x: 0, y: 0, width: 0, height: 0 });
			return {
				box: { x: r.x, y: r.y, width: r.width, height: r.height },
				...(area(aim) > 0 ? { aim } : {}),
				inView,
				visible,
				kind:
					cursor === "pointer" || (cursor === "auto" && clickable)
						? "pointer"
						: cursor === "text" || (cursor === "auto" && editable)
							? "text"
							: "arrow",
				anchor:
					anchorEl && ar
						? {
								box: { x: ar.x, y: ar.y, width: ar.width, height: ar.height },
								value: anchorEl.getAttribute(attr) ?? "",
							}
						: undefined,
			};
		}, ZOOM_ATTRIBUTE)) as Inspected;

		let { box, aim, anchor } = info;
		let inView = info.inView ?? true;
		let visible = info.visible ?? true;
		if (typeof loc.elementHandle === "function") {
			const handle = await loc.elementHandle();
			try {
				for (let f = await handle?.ownerFrame(); f?.parentFrame(); f = f.parentFrame()) {
					const frameEl = await f.frameElement();
					try {
						const o = await frameEl.evaluate((node) => {
							const e = node as HTMLElement;
							const r = e.getBoundingClientRect();
							const c = getComputedStyle(e);
							const sw = e.offsetWidth > 0 ? r.width / e.offsetWidth : 1;
							const sh = e.offsetHeight > 0 ? r.height / e.offsetHeight : 1;
							const padL = Number.parseFloat(c.paddingLeft) || 0;
							const padT = Number.parseFloat(c.paddingTop) || 0;
							const padR = Number.parseFloat(c.paddingRight) || 0;
							const padB = Number.parseFloat(c.paddingBottom) || 0;
							const x = r.x + (e.clientLeft + padL) * sw;
							const y = r.y + (e.clientTop + padT) * sh;
							const cw = Math.max(0, e.clientWidth - padL - padR) * sw;
							const ch = Math.max(0, e.clientHeight - padT - padB) * sh;
							return { sw, sh, x, y, cw, ch };
						});
						const outer = (b: Box): Box => ({
							x: o.x + b.x * o.sw,
							y: o.y + b.y * o.sh,
							width: b.width * o.sw,
							height: b.height * o.sh,
						});
						box = outer(box);
						if (aim) aim = outer(aim);
						if (anchor) anchor = { ...anchor, box: outer(anchor.box) };
						if (
							box.x < o.x - 1 ||
							box.x + box.width > o.x + o.cw + 1 ||
							box.y < o.y - 1 ||
							box.y + box.height > o.y + o.ch + 1
						) {
							inView = false;
						}
						if (box.x + box.width <= o.x || box.x >= o.x + o.cw || box.y + box.height <= o.y || box.y >= o.y + o.ch) {
							visible = false;
						}
					} finally {
						await frameEl.dispose().catch(() => {});
					}
				}
			} finally {
				await handle?.dispose().catch(() => {});
			}
		}
		return { ...info, box, aim: aim ?? box, anchor, inView, visible };
	}

	private inViewport(box: Box) {
		const fitX =
			box.width <= this.viewport.width + 1
				? box.x >= -1 && box.x + box.width <= this.viewport.width + 1
				: box.x + box.width / 2 >= 0 && box.x + box.width / 2 <= this.viewport.width;
		const fitY =
			box.height <= this.viewport.height + 1
				? box.y >= -1 && box.y + box.height <= this.viewport.height + 1
				: box.y + box.height / 2 >= 0 && box.y + box.height / 2 <= this.viewport.height;
		return fitX && fitY;
	}

	/** Scrolls the target into view (animated, recorded) if needed and returns its box. */
	private async prepare(target: Target, alsoVisible?: Locator) {
		const loc = this.locate(target);
		let info = await this.inspect(loc, target);
		if (info.inView === false || !this.inViewport(info.box)) {
			await this.scrollTo(loc, undefined, undefined, alsoVisible);
			info = await this.inspect(loc, target);
			if ((info.inView === false || !this.inViewport(info.box)) && typeof loc.scrollIntoViewIfNeeded === "function") {
				await loc.scrollIntoViewIfNeeded().catch(() => {});
				info = await this.inspect(loc, target);
			}
		}
		return { loc, ...info };
	}

	/** Verifies the target is enabled and unobstructed at `point` (main-page viewport coords). */
	private async verifyActionable(
		loc: Locator,
		target: Target,
		point: Point,
		opts: { requireEnabled?: boolean; checkHit?: boolean },
	) {
		if (opts.requireEnabled && typeof loc.isEnabled === "function") {
			if (!(await loc.isEnabled())) {
				throw new Error(`target is disabled on ${this.page.url()}: ${describeTarget(target)}`);
			}
		}
		if (!opts.checkHit || typeof loc.elementHandle !== "function") return;
		const handle = await loc.elementHandle();
		if (!handle) return;
		const frameHandles: ElementHandle[] = [];
		try {
			for (let f = await handle.ownerFrame(); f?.parentFrame(); f = f.parentFrame()) {
				frameHandles.unshift(await f.frameElement());
			}
			let px = point.x;
			let py = point.y;
			for (const frameEl of frameHandles) {
				const res = await frameEl.evaluate(
					(node, pt) => {
						const e = node as HTMLElement;
						const describe = (el: Element | null) => {
							if (!el) return "nothing";
							const tag = el.tagName.toLowerCase();
							const id = el.id ? `#${el.id}` : "";
							const cls =
								typeof el.className === "string" && el.className.trim()
									? `.${el.className.trim().split(/\s+/).slice(0, 2).join(".")}`
									: "";
							return `<${tag}${id}${cls}>`;
						};
						let hit = document.elementFromPoint(pt.x, pt.y);
						while (hit?.shadowRoot) {
							const inner = hit.shadowRoot.elementFromPoint(pt.x, pt.y);
							if (!inner || inner === hit) break;
							hit = inner;
						}
						const ok = hit === e || (hit !== null && e.contains(hit));
						const r = e.getBoundingClientRect();
						const c = getComputedStyle(e);
						const sw = e.offsetWidth > 0 ? r.width / e.offsetWidth : 1;
						const sh = e.offsetHeight > 0 ? r.height / e.offsetHeight : 1;
						const ox = r.x + (e.clientLeft + (Number.parseFloat(c.paddingLeft) || 0)) * sw;
						const oy = r.y + (e.clientTop + (Number.parseFloat(c.paddingTop) || 0)) * sh;
						return { ok, cover: ok ? null : describe(hit), nx: (pt.x - ox) / sw, ny: (pt.y - oy) / sh };
					},
					{ x: px, y: py },
				);
				if (!res.ok) {
					throw new Error(
						`target ${describeTarget(target)} is covered by ${res.cover} at (${Math.round(point.x)}, ${Math.round(point.y)})`,
					);
				}
				px = res.nx;
				py = res.ny;
			}
			const check = await handle.evaluate(
				(el, pt) => {
					const describe = (node: Element | null) => {
						if (!node) return "nothing";
						const tag = node.tagName.toLowerCase();
						const id = node.id ? `#${node.id}` : "";
						const cls =
							typeof node.className === "string" && node.className.trim()
								? `.${node.className.trim().split(/\s+/).slice(0, 2).join(".")}`
								: "";
						return `<${tag}${id}${cls}>`;
					};
					let hit = document.elementFromPoint(pt.x, pt.y);
					while (hit?.shadowRoot) {
						const inner = hit.shadowRoot.elementFromPoint(pt.x, pt.y);
						if (!inner || inner === hit) break;
						hit = inner;
					}
					const isLabelForEl = (node: Element | null): boolean => {
						const lbl = node?.closest?.("label");
						return Boolean(lbl && (lbl as HTMLLabelElement).control === el);
					};
					// An icon or text without pointer events of its own: the button or link around it takes the click.
					const control = el.closest("button, a, summary, label, [role=button], [role=link]");
					const ok = hit === el || (hit !== null && (el.contains(hit) || control?.contains(hit))) || isLabelForEl(hit);
					// Not a dialog or side bar: those also cover the middle of the window.
					let bar = hit;
					while (bar && !/(sticky|fixed)/.test(getComputedStyle(bar).position))
						bar = bar.assignedSlot ?? bar.parentElement ?? (bar.getRootNode() as ShadowRoot).host ?? null;
					const middle = window.innerHeight * 0.45;
					const b = bar?.getBoundingClientRect();
					return {
						ok,
						cover: ok ? null : describe(hit),
						belowBar: Boolean(b && (b.top > middle || b.bottom < middle)),
					};
				},
				{ x: px, y: py },
			);
			if (!check.ok) {
				throw new (check.belowBar ? BelowBarError : Error)(
					`target ${describeTarget(target)} is covered by ${check.cover} at (${Math.round(point.x)}, ${Math.round(point.y)})`,
				);
			}
		} finally {
			for (const fh of frameHandles) await fh.dispose().catch(() => {});
			await handle.dispose().catch(() => {});
		}
	}

	/**
	 * Travels to `target`, re-checks for layout shifts while traveling (re-aiming up to 3 times),
	 * and verifies the target is enabled and unobstructed before returning.
	 */
	private async approachTarget(target: Target, opts: { requireEnabled?: boolean; checkHit?: boolean } = {}) {
		let info = await this.prepare(target);
		let startMs = this.now();
		let arriveMs = startMs;
		for (let attempt = 0; attempt < 3; attempt++) {
			const pt = this.aimPoint(info.aim);
			await this.travel(pt, info.aim, info.kind);
			arriveMs = this.now();
			await sleep(this.ms(this.pacing.aimDwell));
			if (typeof info.loc.elementHandle !== "function") break;
			const fresh = await this.inspect(info.loc, target);
			// A small move below the cursor (a hover effect) is fine: aim again only when the cursor misses.
			const shifted =
				this.cursor.x < fresh.aim.x + 1 ||
				this.cursor.x > fresh.aim.x + fresh.aim.width - 1 ||
				this.cursor.y < fresh.aim.y + 1 ||
				this.cursor.y > fresh.aim.y + fresh.aim.height - 1;
			if (!shifted) {
				info = { loc: info.loc, ...fresh };
				break;
			}
			info = { loc: info.loc, ...fresh };
			if (info.inView === false || !this.inViewport(info.box)) {
				await this.scrollTo(info.loc);
				info = { loc: info.loc, ...(await this.inspect(info.loc, target)) };
			}
		}
		let uncovered = false;
		// Like Playwright, give a button time to become enabled and a spinner or toast time to go away.
		for (const deadline = Date.now() + ACTIONABLE_TIMEOUT_MS; ; await sleep(100)) {
			try {
				await this.verifyActionable(info.loc, target, this.cursor, opts);
				break;
			} catch (e) {
				if (Date.now() >= deadline) throw e;
				if (!(e instanceof BelowBarError) || uncovered) continue;
				uncovered = true;
				await this.scrollTo(info.loc, undefined, "uncover");
				info = { loc: info.loc, ...(await this.inspect(info.loc, target)) };
				startMs = this.now();
				await this.travel(this.aimPoint(info.aim), info.aim, info.kind);
				arriveMs = this.now();
			}
		}
		return { ...info, startMs, arriveMs };
	}

	private aimPoint(box: Box): Point {
		// Aim near the centre, slightly randomised, never at the exact edge.
		const jx = (this.rand() - 0.5) * Math.min(box.width * 0.3, 24);
		const jy = (this.rand() - 0.5) * Math.min(box.height * 0.3, 8);
		return { x: box.x + box.width / 2 + jx, y: box.y + box.height / 2 + jy };
	}

	private kindAt(p: Point, target: Box | null, targetKind: CursorKind): CursorKind {
		const inside = (b: Box | null) => b && p.x >= b.x && p.x <= b.x + b.width && p.y >= b.y && p.y <= b.y + b.height;
		if (inside(target)) return targetKind;
		if (inside(this.cursorBox)) return this.cursorKind;
		return "arrow";
	}

	/** Moves the real mouse along an eased curve at ~60 Hz, recording every position. */
	private async travel(to: Point, target: Box | null = null, targetKind: CursorKind = "arrow") {
		await this.ensureRecording();
		const from = { ...this.cursor };
		const dist = Math.hypot(to.x - from.x, to.y - from.y);
		const duration = this.fast
			? 0
			: travelDuration(dist, target ? Math.min(target.width, target.height) : 40, this.pacing.speed);
		if (duration > 0) {
			const path = makePath(from, to, this.rand);
			const t0 = performance.now();
			for (;;) {
				const t = Math.min(1, (performance.now() - t0) / duration);
				const p = path(easeAimed(t));
				this.cursor = p;
				await this.page.mouse.move(p.x, p.y);
				this.cursorKind = this.kindAt(p, target, targetKind);
				this.sample("move");
				if (t >= 1) break;
				await sleep(16 - ((performance.now() - t0) % 16));
			}
		}
		this.cursor = to;
		this.cursorKind = this.kindAt(to, target, targetKind);
		if (target) {
			this.cursorBox = target;
			this.cursorKind = targetKind;
		}
		await this.page.mouse.move(to.x, to.y);
		this.sample("move");
	}

	private async showClickRipple(at: Point) {
		if (!this.clickRipple || this.fast) return;
		const cfg = this.clickRipple;
		await this.page
			.evaluate(
				(o) => {
					const z = Number.parseFloat(getComputedStyle(document.documentElement).zoom) || 1;
					const d = document.createElement("div");
					d.setAttribute("data-demoreel-ripple", "");
					d.style.cssText = [
						"position:fixed",
						`left:${o.x / z}px`,
						`top:${o.y / z}px`,
						`width:${o.size}px`,
						`height:${o.size}px`,
						"border-radius:9999px",
						`border:3px solid ${o.color}`,
						`box-shadow:0 0 12px color-mix(in srgb, ${o.color} 50%, transparent)`,
						"pointer-events:none",
						"z-index:2147483647",
						"transform:translate(-50%,-50%) scale(0.35)",
					].join(";");
					document.documentElement.appendChild(d);
					const anim = d.animate(
						[
							{ transform: "translate(-50%,-50%) scale(0.35)", opacity: 0.95 },
							{ transform: "translate(-50%,-50%) scale(1.75)", opacity: 0 },
						],
						{ duration: o.durationMs, easing: "cubic-bezier(0.22, 1, 0.36, 1)", fill: "forwards" },
					);
					anim.onfinish = () => d.remove();
				},
				{ x: at.x, y: at.y, ...cfg },
			)
			.catch(() => {});
	}

	private async clickHere() {
		await this.showClickRipple(this.cursor);
		await this.page.mouse.down();
		this.sample("click");
		await sleep(this.ms(70 + this.rand() * 40));
		await this.page.mouse.up();
		this.sample("mouseup");
	}

	private record(a: Omit<ActionRecord, "endMs"> & { endMs?: number }) {
		const rec: ActionRecord = { ...a, endMs: a.endMs ?? this.now() };
		this.actions.push(rec);
		return rec;
	}

	// ---- public API ---------------------------------------------------------------------------

	async goto(url: string, opts: { waitUntil?: "load" | "domcontentloaded" | "networkidle" } = {}) {
		const startMs = this.now();
		await this.page.goto(url, { waitUntil: opts.waitUntil ?? "load" });
		this.cursorBox = null;
		if (!this.recorder) {
			await this.ensureRecording();
			await this.page.mouse.move(this.cursor.x, this.cursor.y);
			await this.pause(600);
			return;
		}
		this.record({ kind: "goto", startMs, arriveMs: startMs, label: url });
		await this.pause(500);
	}

	async click(target: Target, opts: ActionOptions = {}) {
		await this.ensureRecording();
		await sleep(this.ms(this.pacing.beforeAction));
		const { box, anchor, startMs, arriveMs } = await this.approachTarget(target, {
			requireEnabled: true,
			checkHit: true,
		});
		const urlBefore = this.page.url();
		let navAtMs: number | null = null;
		// Only a new document counts: pushState and #anchors keep the page and must not end the zoom.
		let newDocument = opts.navigates === true;
		let requested = false;
		const onRequest = (request: Request) => {
			if (request.isNavigationRequest() && request.frame() === this.page.mainFrame()) requested = newDocument = true;
		};
		const onNav = (frame: Frame) => {
			if (frame === this.page.mainFrame() && newDocument && navAtMs === null) {
				navAtMs = this.now();
			}
		};
		const hasEvents = typeof this.page.on === "function" && typeof this.page.off === "function";
		if (hasEvents) {
			this.page.on("request", onRequest);
			this.page.on("framenavigated", onNav);
		}
		try {
			// The new page may have the same address: a form that posts to itself, a reload link.
			const nav = opts.navigates
				? this.page.waitForEvent("framenavigated", {
						timeout: 15000,
						predicate: (f) => f === this.page.mainFrame() && (requested || this.page.url() !== urlBefore),
					})
				: null;
			nav?.catch(() => {}); // reported below, unless the click fails first
			await this.clickHere();
			const clickEndMs = this.now();
			this.record({
				kind: "click",
				startMs,
				arriveMs,
				endMs: clickEndMs,
				box,
				zoomBox: anchor?.box,
				zoom: applyZoomAnchor(opts.zoom ?? true, anchor),
				point: { ...this.cursor },
				label: opts.label ?? describeTarget(target),
			});
			if (nav) await nav;
			if (!opts.navigates) {
				await sleep(this.ms(this.pacing.afterClick));
			}
			if (opts.navigates || navAtMs !== null || this.page.url() !== urlBefore) {
				const navStart = navAtMs ?? this.now();
				await this.page.waitForLoadState("load");
				this.cursorBox = null;
				if (opts.navigates || navAtMs !== null) {
					this.record({
						kind: "goto",
						startMs: navStart,
						arriveMs: navStart,
						endMs: this.now(),
						label: this.page.url(),
					});
				}
				if (opts.navigates) {
					await sleep(this.ms(this.pacing.afterClick));
				}
			}
		} finally {
			if (hasEvents) {
				this.page.off("request", onRequest);
				this.page.off("framenavigated", onNav);
			}
		}
	}

	/**
	 * Moves to a `<select>` element and picks an option via Playwright's `selectOption`.
	 */
	async select(
		target: Target,
		value: string | { value?: string; label?: string; index?: number },
		opts: ActionOptions = {},
	) {
		await this.ensureRecording();
		await sleep(this.ms(this.pacing.beforeAction));
		const { loc, box, anchor, startMs, arriveMs } = await this.approachTarget(target, {
			requireEnabled: true,
			checkHit: true,
		});
		await this.showClickRipple(this.cursor);
		this.sample("click");
		await loc.selectOption(value);
		await sleep(this.ms(70));
		this.sample("mouseup");
		this.record({
			kind: "select",
			startMs,
			arriveMs,
			box,
			zoomBox: anchor?.box,
			zoom: applyZoomAnchor(opts.zoom ?? true, anchor),
			point: { ...this.cursor },
			label: opts.label ?? describeTarget(target),
			text: typeof value === "string" ? value : (value.label ?? value.value ?? String(value.index ?? "")),
		});
		await sleep(this.ms(this.pacing.afterClick));
	}

	/**
	 * Drags from a target or viewport point to another target, point, or relative offset `{ dx, dy }`.
	 * Records continuous cursor telemetry so OpenScreen renders the cursor tracking the drag
	 * (useful for 3D canvases, sliders, and drag-and-drop).
	 */
	async drag(
		from: Target | Point,
		to: Target | Point | { dx: number; dy: number },
		opts: ActionOptions & { duration?: number } = {},
	) {
		await this.ensureRecording();
		await sleep(this.ms(this.pacing.beforeAction));
		let fromPoint: Point;
		let box: Box | undefined;
		let aim: Box | undefined;
		let kind: CursorKind = "arrow";
		let anchor: Inspected["anchor"];
		let fromLoc: Locator | undefined;
		if (isPoint(from)) {
			fromPoint = from;
		} else {
			const info = await this.prepare(from);
			fromLoc = info.loc;
			box = info.box;
			aim = info.aim;
			kind = info.kind;
			anchor = info.anchor;
			fromPoint = { x: aim.x + aim.width / 2, y: aim.y + aim.height / 2 };
		}
		let toPoint: Point;
		if (typeof to === "object" && to !== null && "dx" in to && "dy" in to) {
			toPoint = { x: fromPoint.x + to.dx, y: fromPoint.y + to.dy };
		} else if (isPoint(to)) {
			toPoint = to;
		} else {
			const info = await this.prepare(to, fromLoc);
			toPoint = this.aimPoint(info.aim);
			if (fromLoc && !isPoint(from)) {
				const fresh = await this.inspect(fromLoc, from);
				const nextFromPoint = { x: fresh.aim.x + fresh.aim.width / 2, y: fresh.aim.y + fresh.aim.height / 2 };
				const visible =
					fresh.visible !== false &&
					nextFromPoint.x >= 0 &&
					nextFromPoint.x <= this.viewport.width &&
					nextFromPoint.y >= 0 &&
					nextFromPoint.y <= this.viewport.height;
				if (!visible) {
					throw new Error(
						`cannot drag from ${describeTarget(from)} to ${describeTarget(to)}: source scrolled out of view when revealing destination`,
					);
				}
				box = fresh.box;
				aim = fresh.aim;
				kind = fresh.kind;
				anchor = fresh.anchor;
				fromPoint = nextFromPoint;
			}
		}
		const startMs = this.now();
		await this.travel(fromPoint, aim ?? null, kind);
		const arriveMs = this.now();
		await sleep(this.ms(this.pacing.aimDwell));
		await this.page.mouse.down();
		this.sample("click");
		const dist = Math.hypot(toPoint.x - fromPoint.x, toPoint.y - fromPoint.y);
		const dur = this.ms(opts.duration ?? Math.min(1200, Math.max(350, dist * 2.5)));
		if (dur > 0) {
			const ease = (t: number) => (t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2);
			const t0 = performance.now();
			for (;;) {
				const t = Math.min(1, (performance.now() - t0) / dur);
				const k = ease(t);
				const p = { x: fromPoint.x + (toPoint.x - fromPoint.x) * k, y: fromPoint.y + (toPoint.y - fromPoint.y) * k };
				this.cursor = p;
				await this.page.mouse.move(p.x, p.y);
				this.sample("move");
				if (t >= 1) break;
				await sleep(16 - ((performance.now() - t0) % 16));
			}
		}
		this.cursor = toPoint;
		await this.page.mouse.move(toPoint.x, toPoint.y);
		this.sample("move");
		await this.page.mouse.up();
		this.sample("mouseup");
		this.record({
			kind: "drag",
			startMs,
			arriveMs,
			box,
			zoomBox: anchor?.box,
			zoom: applyZoomAnchor(opts.zoom ?? false, anchor),
			point: fromPoint,
			label: opts.label ?? (isPoint(from) ? undefined : describeTarget(from)),
		});
		await sleep(this.ms(this.pacing.afterClick));
	}

	/** Alias for `scene.type()` (types with smooth cursor motion and per-character cadence). */
	async fill(target: Target, text: string, opts: TypeOptions = {}) {
		return this.type(target, text, opts);
	}

	async type(target: Target, text: string, opts: TypeOptions = {}) {
		await this.ensureRecording();
		await sleep(this.ms(this.pacing.beforeAction));
		const { loc, box, anchor, startMs, arriveMs } = await this.approachTarget(target, {
			requireEnabled: true,
			checkHit: true,
		});
		const point = { ...this.cursor };
		await this.clickHere();
		const secret = opts.secret ?? (await loc.evaluate(isSecretField)) === true;
		if (opts.clear) await loc.fill("");
		await sleep(this.ms(180));
		if (this.fast) {
			await this.page.keyboard.type(text);
		} else {
			for (const ch of text) {
				await this.page.keyboard.type(ch);
				const base = this.pacing.typeDelay * (0.55 + this.rand() * 0.9);
				await sleep(this.ms(ch === " " ? base * 1.6 : base));
			}
		}
		this.record({
			kind: "type",
			startMs,
			arriveMs,
			box,
			zoomBox: anchor?.box,
			zoom: applyZoomAnchor(opts.zoom ?? true, anchor),
			point,
			label: opts.label ?? describeTarget(target),
			text: secret ? HIDDEN_TEXT : text,
		});
		await sleep(this.ms(this.pacing.afterType));
	}

	/** Presses a key or chord (Playwright syntax, e.g. "Enter", "Control+K"). */
	async press(key: string, opts: PressOptions = {}) {
		await this.ensureRecording();
		const startMs = this.now();
		await this.page.keyboard.press(key);
		this.record({
			kind: "press",
			startMs,
			arriveMs: startMs,
			label: opts.label ?? key,
			text: key,
			...(opts.show !== undefined ? { showKey: opts.show } : {}),
			...(opts.duration !== undefined ? { keyDurationMs: opts.duration } : {}),
		});
		await sleep(this.ms(260));
	}

	async hover(target: Target, opts: ActionOptions & { dwell?: number } = {}) {
		await this.ensureRecording();
		await sleep(this.ms(this.pacing.beforeAction));
		const { box, aim, kind, anchor } = await this.prepare(target);
		const startMs = this.now();
		await this.travel(this.aimPoint(aim), aim, kind);
		const arriveMs = this.now();
		await sleep(this.ms(opts.dwell ?? 900));
		this.record({
			kind: "hover",
			startMs,
			arriveMs,
			box,
			zoomBox: anchor?.box,
			zoom: applyZoomAnchor(opts.zoom ?? false, anchor),
			label: opts.label ?? describeTarget(target),
		});
	}

	/**
	 * Smoothly scrolls the page (or the target's scroll container) so the target is centred,
	 * or by a pixel delta: `scroll({ by: 600 })`.
	 */
	async scroll(target: Target | { by: number }, opts: { duration?: number } = {}) {
		await this.ensureRecording();
		await sleep(this.ms(this.pacing.beforeAction));
		if (isScrollDelta(target)) {
			await this.animateScroll(target.by, opts.duration);
		} else {
			await this.scrollTo(this.locate(target), opts.duration, "always");
		}
		await sleep(this.ms(350));
	}

	/**
	 * Scrolls until the target can be seen. `"always"`: asked for by the scenario, so also when it can be seen already;
	 * `"uncover"`: to the middle of its scrollers, away from a sticky bar.
	 */
	private async scrollTo(loc: Locator, duration?: number, mode?: "always" | "uncover", alsoVisible?: Locator) {
		const startMs = this.now();
		const scrollTargetInOwnFrame = async (
			el: Element,
			opts: {
				durOverride: number | null;
				speed: number;
				fast: boolean;
				mode?: "always" | "uncover";
				other?: Element | null;
			},
		) => {
			const html = document.documentElement;
			const docScroller = document.scrollingElement ?? html;
			const isScrollY = (n: Element) => {
				const s = getComputedStyle(n);
				return /(auto|scroll|overlay)/.test(s.overflowY) && n.scrollHeight > n.clientHeight + 1;
			};
			const isScrollX = (n: Element) => {
				const s = getComputedStyle(n);
				return /(auto|scroll|overlay)/.test(s.overflowX) && n.scrollWidth > n.clientWidth + 1;
			};
			const hasDescendant = (root: Element, target: Element): boolean => {
				let cur: Node | null = target;
				while (cur) {
					if (cur === root) return true;
					cur = cur.parentNode ?? (cur instanceof ShadowRoot ? cur.host : null);
				}
				return false;
			};
			// Collect scrollable ancestors from innermost to outermost, ending with the document scroller.
			const scrollers: Element[] = [];
			let cur: Element | null = el.parentElement;
			while (cur && cur !== document.body && cur !== html) {
				if (isScrollY(cur) || isScrollX(cur)) scrollers.push(cur);
				cur = cur.parentElement;
			}
			scrollers.push(docScroller);

			let moved = false;
			const ease = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);
			for (const scroller of scrollers) {
				const isDoc = scroller === docScroller || scroller === html || scroller === document.body;
				const r = el.getBoundingClientRect();
				const pair =
					opts.other && (isDoc || hasDescendant(scroller, opts.other)) ? opts.other.getBoundingClientRect() : null;
				const uTop = pair ? Math.min(r.top, pair.top) : r.top;
				const uBottom = pair ? Math.max(r.bottom, pair.bottom) : r.bottom;
				const uLeft = pair ? Math.min(r.left, pair.left) : r.left;
				const uRight = pair ? Math.max(r.right, pair.right) : r.right;
				let dx = 0;
				let dy = 0;
				if (isDoc) {
					const canY = scroller.scrollHeight > scroller.clientHeight + 1;
					const canX = scroller.scrollWidth > scroller.clientWidth + 1;
					if (canY && (opts.mode || r.top < 0 || r.bottom > window.innerHeight)) {
						if (pair && uBottom - uTop <= window.innerHeight) {
							dy = (uTop + uBottom) / 2 - window.innerHeight * 0.5;
						} else {
							dy = r.top + r.height / 2 - window.innerHeight * 0.45;
						}
					}
					if (canX && (r.left < 0 || r.right > window.innerWidth)) {
						if (pair && uRight - uLeft <= window.innerWidth) {
							dx = (uLeft + uRight) / 2 - window.innerWidth * 0.5;
						} else {
							dx = r.left + r.width / 2 - window.innerWidth * 0.5;
						}
					}
				} else {
					const sr = scroller.getBoundingClientRect();
					const sx = (scroller as HTMLElement).offsetWidth > 0 ? sr.width / (scroller as HTMLElement).offsetWidth : 1;
					const sy =
						(scroller as HTMLElement).offsetHeight > 0 ? sr.height / (scroller as HTMLElement).offsetHeight : 1;
					const cLeft = sr.left + scroller.clientLeft * sx;
					const cTop = sr.top + scroller.clientTop * sy;
					const cWidth = scroller.clientWidth * sx;
					const cHeight = scroller.clientHeight * sy;
					if (isScrollY(scroller) && (opts.mode === "uncover" || r.top < cTop || r.bottom > cTop + cHeight)) {
						if (pair && uBottom - uTop <= cHeight) {
							dy = ((uTop + uBottom) / 2 - (cTop + cHeight * 0.5)) / sy;
						} else {
							dy = (r.top + r.height / 2 - (cTop + cHeight * 0.5)) / sy;
						}
					}
					if (isScrollX(scroller) && (r.left < cLeft || r.right > cLeft + cWidth)) {
						if (pair && uRight - uLeft <= cWidth) {
							dx = ((uLeft + uRight) / 2 - (cLeft + cWidth * 0.5)) / sx;
						} else {
							dx = (r.left + r.width / 2 - (cLeft + cWidth * 0.5)) / sx;
						}
					}
				}
				const fromX = scroller.scrollLeft;
				const fromY = scroller.scrollTop;
				const maxX = Math.max(0, scroller.scrollWidth - scroller.clientWidth);
				const maxY = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
				const toX = Math.max(0, Math.min(maxX, fromX + dx));
				const toY = Math.max(0, Math.min(maxY, fromY + dy));
				const moveDist = Math.hypot(toX - fromX, toY - fromY);
				if (moveDist < 1) continue;
				moved = true;

				const prevHtmlBehavior = html.style.scrollBehavior;
				const prevScrollerBehavior = (scroller as HTMLElement).style.scrollBehavior;
				html.style.scrollBehavior = "auto";
				(scroller as HTMLElement).style.scrollBehavior = "auto";
				const baseDur = opts.durOverride ?? Math.min(1600, Math.max(500, 380 + moveDist * 0.6));
				const dur = opts.fast ? 0 : baseDur / opts.speed;
				if (dur <= 0) {
					scroller.scrollLeft = toX;
					scroller.scrollTop = toY;
				} else {
					await new Promise<void>((resolve) => {
						const t0 = performance.now();
						const step = () => {
							const t = Math.min(1, (performance.now() - t0) / dur);
							const k = ease(t);
							scroller.scrollLeft = fromX + (toX - fromX) * k;
							scroller.scrollTop = fromY + (toY - fromY) * k;
							if (t < 1) requestAnimationFrame(step);
							else resolve();
						};
						requestAnimationFrame(step);
					});
				}
				html.style.scrollBehavior = prevHtmlBehavior;
				(scroller as HTMLElement).style.scrollBehavior = prevScrollerBehavior;
			}
			return moved;
		};
		const evalOpts = { durOverride: duration ?? null, speed: this.pacing.speed, fast: this.fast, mode };
		let moved: boolean;
		if (alsoVisible && typeof loc.elementHandle === "function" && typeof alsoVisible.elementHandle === "function") {
			const [toHandle, otherHandle] = await Promise.all([loc.elementHandle(), alsoVisible.elementHandle()]);
			try {
				const sameFrame = toHandle && otherHandle && (await toHandle.ownerFrame()) === (await otherHandle.ownerFrame());
				if (toHandle && sameFrame) {
					moved = await toHandle.evaluate(scrollTargetInOwnFrame, { ...evalOpts, other: otherHandle });
				} else {
					moved = await loc.evaluate(scrollTargetInOwnFrame, evalOpts);
				}
			} finally {
				await otherHandle?.dispose().catch(() => {});
				await toHandle?.dispose().catch(() => {});
			}
		} else {
			moved = await loc.evaluate(scrollTargetInOwnFrame, evalOpts);
		}
		// If the target lives inside an iframe, also scroll enclosing frame elements into view.
		if (typeof loc.elementHandle === "function") {
			const handle = await loc.elementHandle();
			try {
				for (let f = await handle?.ownerFrame(); f?.parentFrame(); f = f.parentFrame()) {
					const frameEl = await f.frameElement();
					try {
						if (await frameEl.evaluate(scrollTargetInOwnFrame, evalOpts)) moved = true;
					} finally {
						await frameEl.dispose().catch(() => {});
					}
				}
			} finally {
				await handle?.dispose().catch(() => {});
			}
		}
		// A scroll in the timeline ends the zoom: only when something moved.
		if (!moved && mode !== "always") return;
		this.cursorBox = null;
		this.record({ kind: "scroll", startMs, arriveMs: startMs });
	}

	/** Scrolls the page by `delta` px, or what scrolls in its place: pages with a fixed shell scroll in a container. */
	private async animateScroll(delta: number, duration?: number) {
		const startMs = this.now();
		const dur = this.ms(duration ?? Math.min(1600, Math.max(500, 380 + Math.abs(delta) * 0.6)));
		const moved = await this.page.locator("html").evaluate(
			async (html, args) => {
				const range = (n: Element) => n.scrollHeight - n.clientHeight;
				const scrolls = (n: Element) => /(auto|scroll|overlay)/.test(getComputedStyle(n).overflowY) && range(n) > 1;
				const canMove = (n: Element) => scrolls(n) && (args.delta > 0 ? n.scrollTop < range(n) - 1 : n.scrollTop > 0);
				const page = document.scrollingElement ?? html;
				// The window takes its overflow from <html>, or from <body> if <html> has none.
				const root = getComputedStyle(html).overflowY === "visible" ? (document.body ?? html) : html;
				const locked = /(hidden|clip)/.test(getComputedStyle(root).overflowY);
				let scroller: Element | undefined;
				if (locked || range(page) <= 1) {
					// Like a mouse wheel: what scrolls below the cursor. Else the largest one in the window.
					let el = document.elementFromPoint(args.cursor.x, args.cursor.y);
					while (el && !canMove(el)) el = el.parentElement ?? (el.getRootNode() as ShadowRoot).host ?? null;
					const visibleArea = (n: Element) => {
						const r = n.getBoundingClientRect();
						const w = Math.min(r.right, window.innerWidth) - Math.max(r.left, 0);
						const h = Math.min(r.bottom, window.innerHeight) - Math.max(r.top, 0);
						return Math.max(0, w) * Math.max(0, h);
					};
					scroller =
						el ??
						[...document.querySelectorAll("body, body *")]
							.filter((n) => canMove(n) && visibleArea(n) > 0)
							.sort((a, b) => visibleArea(b) - visibleArea(a))[0];
				}
				const box = (scroller ?? page) as HTMLElement;
				const styles = [html, box].map((n) => (n as HTMLElement).style);
				const before = styles.map((style) => style.scrollBehavior);
				for (const style of styles) style.scrollBehavior = "auto";
				const from = box.scrollTop;
				const to = Math.max(0, Math.min(range(box), from + args.delta));
				const ease = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);
				if (args.dur <= 0 || Math.abs(to - from) < 1) {
					box.scrollTop = to;
				} else {
					await new Promise<void>((resolve) => {
						const t0 = performance.now();
						const step = () => {
							const t = Math.min(1, (performance.now() - t0) / args.dur);
							box.scrollTop = from + (to - from) * ease(t);
							if (t < 1) requestAnimationFrame(step);
							else resolve();
						};
						requestAnimationFrame(step);
					});
				}
				const end = box.scrollTop;
				styles.forEach((style, i) => {
					style.scrollBehavior = before[i]!;
				});
				return Math.abs(end - from) >= 1;
			},
			{ delta, dur, cursor: this.cursor },
		);
		// A scroll in the timeline ends the zoom: only when something moved.
		if (!moved) {
			console.error(`warning: scene.scroll({ by: ${delta} }) moved nothing: the page is at its end or can't scroll`);
			return;
		}
		this.cursorBox = null;
		this.record({ kind: "scroll", startMs, arriveMs: startMs });
	}

	/**
	 * Moves the cursor to an element (centre) or to a viewport point without clicking.
	 * Unlike `hover`, it does not dwell and never zooms.
	 */
	async moveTo(target: Target | Point, opts: { label?: string } = {}) {
		await this.ensureRecording();
		const startMs = this.now();
		if (isPoint(target)) {
			await this.travel({ x: target.x, y: target.y });
			this.record({ kind: "move", startMs, arriveMs: this.now(), label: opts.label });
			return;
		}
		const { box, aim, kind } = await this.prepare(target);
		await this.travel(this.aimPoint(aim), aim, kind);
		this.record({
			kind: "move",
			startMs,
			arriveMs: this.now(),
			box,
			zoom: false,
			label: opts.label ?? describeTarget(target),
		});
	}

	/**
	 * Explicit zoom onto an element for `duration` ms, overriding automatic zooms in that window.
	 * Non-blocking by default: script the actions to show while zoomed right after it.
	 */
	async zoom(target: Target, opts: ZoomOptions = {}) {
		await this.ensureRecording();
		const { box } = await this.prepare(target);
		const startMs = this.now();
		const duration = this.ms(opts.duration ?? 2500);
		const hint: ZoomHint = {
			...(opts.depth ? { depth: opts.depth } : {}),
			...(opts.context ? { context: opts.context } : {}),
		};
		this.record({
			kind: "zoom",
			startMs,
			arriveMs: startMs,
			endMs: startMs + duration,
			box,
			zoom: Object.keys(hint).length ? hint : true,
			label: opts.label ?? describeTarget(target),
		});
		if (opts.wait && !this.fast) await sleep(duration);
	}

	/** Draws an outline (and optional spotlight dim / badge) around an element in the page. */
	async highlight(target: Target, opts: HighlightOptions = {}) {
		await this.ensureRecording();
		const { loc, box, anchor } = await this.prepare(target);
		const startMs = this.now();
		const duration = this.ms(opts.duration ?? 1800);
		const dimAlpha =
			opts.dim === true ? 0.55 : typeof opts.dim === "number" ? Math.min(0.95, Math.max(0, opts.dim)) : 0;
		await loc.evaluate(
			(el, o) => {
				const getZoom = () => Number.parseFloat(getComputedStyle(document.documentElement).zoom) || 1;
				const d = document.createElement("div");
				d.setAttribute("data-demoreel-highlight", "");
				const glow = `0 0 0 4px color-mix(in srgb, ${o.color} 30%, transparent), 0 0 24px 4px color-mix(in srgb, ${o.color} 45%, transparent)`;
				const shadow = o.dimAlpha > 0 ? `${glow}, 0 0 0 9999px rgba(6, 9, 20, ${o.dimAlpha})` : glow;
				d.style.cssText = [
					"position:fixed",
					`border:3px solid ${o.color}`,
					"border-radius:10px",
					`box-shadow:${shadow}`,
					"pointer-events:none",
					"z-index:2147483647",
					"opacity:0",
					"transition:opacity 220ms ease-out",
				].join(";");
				let badgeEl: HTMLDivElement | null = null;
				if (o.badge) {
					badgeEl = document.createElement("div");
					badgeEl.textContent = o.badge;
					badgeEl.style.cssText = [
						"position:absolute",
						"left:0",
						`background:${o.color}`,
						"color:#0b1020",
						"font:700 13px/1.2 Inter,system-ui,-apple-system,sans-serif",
						"padding:5px 10px",
						"border-radius:7px",
						"white-space:nowrap",
						"box-shadow:0 4px 16px rgba(0,0,0,0.35)",
					].join(";");
					d.appendChild(badgeEl);
				}
				const updatePos = () => {
					if (!el.isConnected) {
						d.style.display = "none";
						return;
					}
					const rect = el.getBoundingClientRect();
					if (rect.width === 0 && rect.height === 0) {
						d.style.display = "none";
						return;
					}
					// Lengths inside a zoomed page (cssZoom) are scaled, rects are not.
					const z = getZoom();
					const left = rect.left / z;
					const top = rect.top / z;
					const width = rect.width / z;
					const height = rect.height / z;
					d.style.display = "";
					d.style.left = `${left - o.padding}px`;
					d.style.top = `${top - o.padding}px`;
					d.style.width = `${width + 2 * o.padding}px`;
					d.style.height = `${height + 2 * o.padding}px`;
					if (badgeEl) {
						const above = top - o.padding > 44;
						badgeEl.style.bottom = above ? "calc(100% + 10px)" : "";
						badgeEl.style.top = above ? "" : "calc(100% + 10px)";
					}
				};
				updatePos();
				document.documentElement.appendChild(d);
				let alive = true;
				let raf = 0;
				const track = () => {
					if (!alive) return;
					updatePos();
					raf = requestAnimationFrame(track);
				};
				requestAnimationFrame(() => {
					d.style.opacity = "1";
					raf = requestAnimationFrame(track);
				});
				setTimeout(
					() => {
						d.style.opacity = "0";
						setTimeout(() => {
							alive = false;
							cancelAnimationFrame(raf);
							d.remove();
						}, 260);
					},
					Math.max(0, o.duration - 260),
				);
			},
			{ duration, color: opts.color ?? "#ffcc00", padding: opts.padding ?? 6, dimAlpha, badge: opts.badge ?? "" },
		);
		this.record({
			kind: "highlight",
			startMs,
			arriveMs: startMs,
			endMs: startMs + duration,
			box,
			zoomBox: anchor?.box,
			zoom: applyZoomAnchor(opts.zoom ?? false, anchor),
			label: opts.label ?? describeTarget(target),
		});
		if (opts.wait && !this.fast) await sleep(duration);
	}

	async pause(ms: number) {
		await this.ensureRecording();
		const startMs = this.now();
		await sleep(this.ms(ms));
		this.sample("move");
		this.record({ kind: "pause", startMs, arriveMs: startMs });
	}

	/**
	 * Shows a caption (rendered by OpenScreen as a text annotation, so it stays sharp and
	 * unaffected by zoom). Non-blocking unless `wait` is set.
	 */
	async caption(text: string, opts: { duration?: number; wait?: boolean; animation?: CaptionAnimation } = {}) {
		await this.ensureRecording();
		const duration = this.ms(opts.duration ?? 2600);
		const startMs = this.now();
		this.captions.push({
			text,
			startMs,
			endMs: startMs + duration,
			...(opts.animation ? { animation: opts.animation } : {}),
		});
		if (opts.wait && !this.fast) await sleep(duration);
	}

	private hookBlurNavigation() {
		if (this.blurNavHooked || typeof this.page.on !== "function") return;
		this.blurNavHooked = true;
		this.page.on("framenavigated", (frame) => {
			if (frame !== this.page.mainFrame()) return;
			const navMs = this.now();
			const remaining: typeof this.ephemeralBlurs = [];
			for (const entry of this.ephemeralBlurs) {
				if (entry.blur.endMs === "end" || entry.blur.endMs > navMs) {
					entry.blur.endMs = navMs;
					entry.action.endMs = navMs;
					console.error(
						`warning: scene.redact(${entry.label}) ended on navigation — pass a CSS selector or scenario.redact to keep it blurred across pages`,
					);
				} else {
					remaining.push(entry);
				}
			}
			this.ephemeralBlurs = remaining;
		});
	}

	/**
	 * Blurs or pixelates (`type: "mosaic"`) a DOM element or stage-percent rect (`{ x, y, width, height }`)
	 * — ideal for redacting API keys, emails, or account IDs.
	 * DOM targets (both Gaussian blur and mosaic) are hidden directly in the page so they stay locked
	 * through scrolling and zooms; CSS selectors also persist across navigations.
	 * Defaults to staying blurred until the end of the recording (`duration: "end"`).
	 */
	async blur(target: Target | { x: number; y: number; width: number; height: number }, opts: BlurOptions = {}) {
		await this.ensureRecording();
		const startMs = this.now();
		const dur = opts.duration ?? "end";
		const endMs = dur === "end" ? "end" : startMs + this.ms(dur);
		const isStageRect =
			typeof target === "object" &&
			target !== null &&
			!isLocator(target) &&
			"x" in target &&
			"y" in target &&
			"width" in target &&
			"height" in target;
		let box: Box | undefined;
		let rect: { x: number; y: number; width: number; height: number } | undefined;
		let label = opts.label;
		const modePref = opts.mode ?? "auto";
		const blurType = opts.type ?? "blur";
		const useDom = !isStageRect && modePref !== "overlay";
		let persistedCss = false;
		if (isStageRect) {
			rect = target as { x: number; y: number; width: number; height: number };
			label ??= "blur rect";
		} else {
			const loc = this.locate(target as Target);
			const inspected = await this.inspect(loc, target as Target);
			box = inspected.box;
			label ??= describeTarget(target as Target);
			if (useDom) {
				const intensity = Math.min(40, Math.max(2, opts.intensity ?? 14));
				const blurPx = Math.max(2, Math.round(intensity * 0.65));
				const blockSize = Math.min(
					48,
					Math.max(8, Math.round(opts.blockSize ?? Math.max(12, Math.min(36, box.height * 0.35)))),
				);
				const restoreAfterMs = typeof endMs === "number" ? Math.max(0, endMs - startMs) : null;
				const candidateCss =
					typeof target === "string"
						? target
						: typeof target === "object" &&
							  target !== null &&
							  !isLocator(target) &&
							  "css" in target &&
							  target.nth === undefined
							? target.css
							: null;
				const validCssSelector =
					candidateCss && typeof this.page.evaluate === "function"
						? await this.page
								.evaluate((sel) => {
									try {
										return typeof CSS !== "undefined" && typeof CSS.supports === "function"
											? CSS.supports(`selector(${sel})`)
											: Boolean(document.querySelector(sel));
									} catch {
										return false;
									}
								}, candidateCss)
								.catch(() => false)
						: false;
				const filterId = `demoreel-mosaic-${blockSize}`;
				const filterCss = blurType === "mosaic" ? `url(#${filterId})` : `blur(${blurPx}px)`;

				const filterSvg = blurType === "mosaic" ? mosaicFilter(filterId, blockSize) : null;
				const hidden = await loc.evaluate(hideElement, { filterCss, filterId, filterSvg, restoreAfterMs });
				// The rule covers elements that come later: on a new page, or drawn again by a framework. It doesn't reach
				// into shadow roots: those redactions end at the navigation, with a warning.
				if (validCssSelector && candidateCss && hidden?.inDocument) {
					persistedCss = true;
					const rule = {
						id: `demoreel-redact-${++this.redactSeq}`,
						css: `${candidateCss} { filter: ${filterCss} !important; user-select: none !important; }`,
						filterSvg,
						expiresAt: restoreAfterMs !== null ? Date.now() + restoreAfterMs : null,
					};
					await this.page.evaluate(addRedactRule, rule);
					if (typeof this.page.context === "function") {
						await this.page.context().addInitScript(addRedactRule, rule);
					}
				}
			}
		}
		const blurEntry: BlurAnnotation = {
			startMs,
			endMs,
			...(box ? { box } : {}),
			...(rect ? { rect } : {}),
			padding: opts.padding,
			type: opts.type,
			shape: opts.shape,
			color: opts.color,
			intensity: opts.intensity,
			blockSize: opts.blockSize,
			mode: useDom ? "dom" : "overlay",
			label,
		};
		this.blurs.push(blurEntry);
		const actionEntry = this.record({
			kind: "blur",
			startMs,
			arriveMs: startMs,
			endMs: typeof endMs === "number" ? endMs : startMs,
			...(box ? { box } : {}),
			zoom: false,
			label,
		});
		if (useDom && !persistedCss) {
			this.ephemeralBlurs.push({ blur: blurEntry, action: actionEntry, label: label ?? "blur" });
			this.hookBlurNavigation();
		}
		if (opts.wait && typeof endMs === "number" && !this.fast) {
			await sleep(Math.max(0, endMs - this.now()));
		}
	}

	/** Readable alias for `scene.blur(target, opts)` (redacting sensitive UI elements). */
	async redact(target: Target | { x: number; y: number; width: number; height: number }, opts: BlurOptions = {}) {
		return this.blur(target, opts);
	}

	/**
	 * Draws a crisp vector arrow pointing at a DOM element (or inside a stage-percent rect).
	 * Element targets are drawn in the page so they track scrolling and zooms smoothly.
	 * Non-blocking unless `wait` is set.
	 */
	async arrow(target: Target | { x: number; y: number; width: number; height: number }, opts: ArrowOptions = {}) {
		await this.ensureRecording();
		const isStageRect =
			typeof target === "object" &&
			target !== null &&
			!isLocator(target) &&
			"x" in target &&
			"y" in target &&
			"width" in target &&
			"height" in target;
		let box: Box | undefined;
		let rect: { x: number; y: number; width: number; height: number } | undefined;
		let label = opts.label;
		const direction = opts.direction ?? "down-right";
		const color = opts.color ?? "#ffcc00";
		const strokeWidth = opts.strokeWidth ?? 4;
		const sizePct = Math.min(40, Math.max(3, opts.size ?? 9));
		const duration = this.ms(opts.duration ?? 2200);
		let loc: Locator | null = null;
		if (isStageRect) {
			rect = target as { x: number; y: number; width: number; height: number };
			label ??= "arrow";
		} else {
			const inspected = await this.prepare(target as Target);
			loc = inspected.loc;
			box = inspected.box;
			label ??= describeTarget(target as Target);
		}
		const startMs = this.now();
		const endMs = startMs + duration;
		if (loc) {
			await loc.evaluate(
				(el, o) => {
					const getZoom = () => Number.parseFloat(getComputedStyle(document.documentElement).zoom) || 1;
					const svgNs = "http://www.w3.org/2000/svg";
					const wrap = document.createElement("div");
					wrap.setAttribute("data-demoreel-arrow", "");
					wrap.style.cssText = [
						"position:fixed",
						"pointer-events:none",
						"z-index:2147483647",
						"opacity:0",
						"transition:opacity 180ms ease-out",
					].join(";");
					const svg = document.createElementNS(svgNs, "svg");
					svg.setAttribute("viewBox", "0 0 100 100");
					svg.style.cssText = "width:100%;height:100%;overflow:visible;filter:drop-shadow(0 2px 6px rgba(0,0,0,0.45))";
					const vecs: Record<string, [number, number, number, number]> = {
						down: [50, 12, 50, 88],
						up: [50, 88, 50, 12],
						right: [12, 50, 88, 50],
						left: [88, 50, 12, 50],
						"down-right": [16, 16, 84, 84],
						"down-left": [84, 16, 16, 84],
						"up-right": [16, 84, 84, 16],
						"up-left": [84, 84, 16, 16],
					};
					const [x1, y1, x2, y2] = vecs[o.direction] ?? vecs["down-right"];
					const ang = Math.atan2(y2 - y1, x2 - x1);
					const head = 24;
					const hx1 = x2 - head * Math.cos(ang - Math.PI / 6);
					const hy1 = y2 - head * Math.sin(ang - Math.PI / 6);
					const hx2 = x2 - head * Math.cos(ang + Math.PI / 6);
					const hy2 = y2 - head * Math.sin(ang + Math.PI / 6);
					const sw = Math.max(4, o.strokeWidth * 2);
					const line = document.createElementNS(svgNs, "line");
					line.setAttribute("x1", String(x1));
					line.setAttribute("y1", String(y1));
					line.setAttribute("x2", String(x2));
					line.setAttribute("y2", String(y2));
					line.setAttribute("stroke", o.color);
					line.setAttribute("stroke-width", String(sw));
					line.setAttribute("stroke-linecap", "round");
					const poly = document.createElementNS(svgNs, "polyline");
					poly.setAttribute("points", `${hx1},${hy1} ${x2},${y2} ${hx2},${hy2}`);
					poly.setAttribute("fill", "none");
					poly.setAttribute("stroke", o.color);
					poly.setAttribute("stroke-width", String(sw));
					poly.setAttribute("stroke-linecap", "round");
					poly.setAttribute("stroke-linejoin", "round");
					svg.append(line, poly);
					wrap.appendChild(svg);

					const updatePos = () => {
						if (!el.isConnected) {
							wrap.style.display = "none";
							return;
						}
						const r = el.getBoundingClientRect();
						if (r.width === 0 && r.height === 0) {
							wrap.style.display = "none";
							return;
						}
						const z = getZoom();
						const tx = r.left / z;
						const ty = r.top / z;
						const tw = r.width / z;
						const th = r.height / z;
						const sizePx = Math.max(28, (Math.min(window.innerWidth, window.innerHeight) / z) * (o.sizePct / 100));
						const gap = 8;
						let x = tx + tw / 2 - sizePx / 2;
						let y = ty + th / 2 - sizePx / 2;
						if (o.direction === "down") y = ty - sizePx - gap;
						else if (o.direction === "up") y = ty + th + gap;
						else if (o.direction === "right") x = tx - sizePx - gap;
						else if (o.direction === "left") x = tx + tw + gap;
						else if (o.direction === "down-right") {
							x = tx - sizePx - gap * 0.5;
							y = ty - sizePx - gap * 0.5;
						} else if (o.direction === "down-left") {
							x = tx + tw + gap * 0.5;
							y = ty - sizePx - gap * 0.5;
						} else if (o.direction === "up-right") {
							x = tx - sizePx - gap * 0.5;
							y = ty + th + gap * 0.5;
						} else if (o.direction === "up-left") {
							x = tx + tw + gap * 0.5;
							y = ty + th + gap * 0.5;
						}
						// At the edge of the window: the whole arrow stays in the picture while its target is.
						const maxX = window.innerWidth / z;
						const maxY = window.innerHeight / z;
						if (tx + tw > 0 && ty + th > 0 && tx < maxX && ty < maxY) {
							x = Math.max(0, Math.min(maxX - sizePx, x));
							y = Math.max(0, Math.min(maxY - sizePx, y));
						}
						wrap.style.display = "";
						wrap.style.left = `${x}px`;
						wrap.style.top = `${y}px`;
						wrap.style.width = `${sizePx}px`;
						wrap.style.height = `${sizePx}px`;
					};
					updatePos();
					document.documentElement.appendChild(wrap);
					let alive = true;
					let raf = 0;
					const track = () => {
						if (!alive) return;
						updatePos();
						raf = requestAnimationFrame(track);
					};
					requestAnimationFrame(() => {
						wrap.style.opacity = "1";
						raf = requestAnimationFrame(track);
					});
					setTimeout(
						() => {
							wrap.style.opacity = "0";
							setTimeout(() => {
								alive = false;
								cancelAnimationFrame(raf);
								wrap.remove();
							}, 220);
						},
						Math.max(0, o.duration - 220),
					);
				},
				{ duration, direction, color, strokeWidth, sizePct },
			);
		}
		this.arrows.push({
			startMs,
			endMs,
			...(box ? { box } : {}),
			...(rect ? { rect } : {}),
			direction,
			color: opts.color,
			strokeWidth: opts.strokeWidth,
			size: opts.size,
			mode: loc ? "dom" : "overlay",
			label,
		});
		this.record({
			kind: "arrow",
			startMs,
			arriveMs: startMs,
			endMs,
			...(box ? { box } : {}),
			zoom: false,
			label,
		});
		if (opts.wait && !this.fast) await sleep(duration);
	}

	/**
	 * Overlays an image/logo (local PNG/JPG/SVG/WebP path or `data:image/...` URL) on the rendered
	 * canvas at stage-percent coordinates (`0..100`). Non-blocking unless `wait` is set.
	 */
	async image(src: string, opts: ImageOptions = {}) {
		await this.ensureRecording();
		const startMs = this.now();
		const dur = opts.duration ?? 2600;
		const endMs = dur === "end" ? "end" : startMs + this.ms(dur);
		const label = opts.label ?? (src.startsWith("data:") ? "image" : path.basename(src));
		this.images.push({
			startMs,
			endMs,
			src,
			x: opts.x ?? 68,
			y: opts.y ?? 10,
			width: opts.width ?? 26,
			height: opts.height ?? 26,
			label,
		});
		this.record({
			kind: "image",
			startMs,
			arriveMs: startMs,
			endMs: typeof endMs === "number" ? endMs : startMs,
			zoom: false,
			label,
		});
		if (opts.wait && typeof endMs === "number" && !this.fast) {
			await sleep(Math.max(0, endMs - this.now()));
		}
	}

	private getVoiceSynthesizer(): VoiceSynthesizer {
		if (!this.voiceSynthesizer) {
			this.voiceSynthesizer = createVoiceSynthesizer(this.voiceConfig);
		}
		return this.voiceSynthesizer;
	}

	/**
	 * Speaks a voiceover line (synthesized & cached via `@phil65/anyvoice`), automatically synced
	 * to the recording timeline and muxed into the rendered MP4 (+ `.vtt` subtitles).
	 *
	 * Three ways to synchronize speech and UI actions:
	 * - Standalone beat: `await scene.say("Welcome to FormCAD.")` (holds for speech duration)
	 * - Narrate while acting: `await scene.say("Pick Bracket.", async (cue) => { await scene.click(...); })`
	 * - Non-blocking: `const cue = await scene.say("...", { wait: false }); ...; await cue.done();`
	 */
	async say(text: string): Promise<VoiceCueHandle>;
	async say(text: string, fn: (cue: VoiceCueHandle) => Promise<void> | void): Promise<VoiceCueHandle>;
	async say(
		text: string,
		opts: SayOptions,
		fn?: (cue: VoiceCueHandle) => Promise<void> | void,
	): Promise<VoiceCueHandle>;
	async say(
		text: string,
		optsOrFn?: SayOptions | ((cue: VoiceCueHandle) => Promise<void> | void),
		maybeFn?: (cue: VoiceCueHandle) => Promise<void> | void,
	): Promise<VoiceCueHandle> {
		const opts: SayOptions = typeof optsOrFn === "function" ? {} : (optsOrFn ?? {});
		const fn = typeof optsOrFn === "function" ? optsOrFn : maybeFn;

		await this.ensureRecording();

		if (this.voiceConfig.enabled === false) {
			const now = this.now();
			const cue: VoiceCue = {
				id: `cue-${String(this.voiceCues.length + 1).padStart(2, "0")}`,
				text,
				startMs: Math.round(now),
				endMs: Math.round(now),
				durationMs: 0,
				audioFile: "",
				timings: [],
			};
			const noop: VoiceCueHandle = {
				cue,
				done: async () => {},
				at: async () => {},
			};
			if (fn) await fn(noop);
			return noop;
		}

		const synth = this.getVoiceSynthesizer();
		const audio = await synth.synthesize(text, {
			voice: opts.voice,
			speed: opts.speed,
			pitch: opts.pitch,
			volume: opts.volume,
			instructions: opts.instructions,
		});

		// Anti-overlap: wait for any previous still-speaking cue (+ breath gap) before starting.
		const gapMs = opts.gapMs ?? this.voiceConfig.gapMs ?? DEFAULT_VOICE_GAP_MS;
		if (!this.fast && this.lastVoiceEndMs > 0) {
			const waitUntil = this.lastVoiceEndMs + gapMs;
			const remaining = waitUntil - this.now();
			if (remaining > 0) await sleep(remaining);
		}

		const startMs = this.now();
		const endMs = startMs + audio.durationMs;
		const id = `cue-${String(this.voiceCues.length + 1).padStart(2, "0")}`;
		let audioFile = "";
		if (this.voiceOutDir) {
			fs.mkdirSync(this.voiceOutDir, { recursive: true });
			const rel = path.join("voice", `${id}.wav`);
			fs.writeFileSync(path.join(this.voiceOutDir, `${id}.wav`), audio.wav);
			audioFile = rel;
		}

		const cue: VoiceCue = {
			id,
			text,
			startMs: Math.round(startMs),
			endMs: Math.round(endMs),
			durationMs: Math.round(audio.durationMs),
			audioFile,
			timings: audio.timings,
		};
		this.voiceCues.push(cue);
		this.lastVoiceEndMs = endMs;

		const captionsMode = opts.captions ?? this.voiceConfig.captions ?? "vtt";
		if (captionsMode === "burned") {
			this.captions.push(...chunkVoiceCaptions(cue));
		}

		const padMs = opts.padMs ?? this.voiceConfig.padMs ?? DEFAULT_VOICE_PAD_MS;
		let wordCursor = 0;
		const handle: VoiceCueHandle = {
			cue,
			done: async () => {
				if (this.fast) return;
				const remaining = endMs + padMs - this.now();
				if (remaining > 0) await sleep(remaining);
			},
			at: async (word: string | RegExp, offsetMs = 0) => {
				if (this.fast) return;
				const hit = findWordTiming(cue.timings, word, wordCursor);
				if (!hit) return;
				wordCursor = hit.index + 1;
				const targetMs = startMs + hit.timing.offsetMs + offsetMs;
				const remaining = targetMs - this.now();
				if (remaining > 0) await sleep(remaining);
			},
		};

		const label = opts.label ?? (text.length > 52 ? `${text.slice(0, 49)}...` : text);
		if (fn) {
			const tAct = this.now();
			await fn(handle);
			cue.actionDurationMs = Math.round(this.now() - tAct);
			await handle.done();
			this.record({ kind: "say", startMs, arriveMs: startMs, endMs: Math.max(endMs, this.now()), text, label });
		} else if (opts.wait !== false) {
			await handle.done();
			this.record({ kind: "say", startMs, arriveMs: startMs, endMs: Math.max(endMs, this.now()), text, label });
		} else {
			this.record({ kind: "say", startMs, arriveMs: startMs, endMs, text, label });
		}
		return handle;
	}
}
