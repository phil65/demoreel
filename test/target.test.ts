import type { Locator, Page } from "playwright";
import { describe, expect, it } from "vitest";
import type { ScreencastRecorder } from "../src/recorder.ts";
import { describeTarget, resolveTarget, Scene, type Target } from "../src/scene.ts";

interface Call {
	method: string;
	args: unknown[];
}

function makeFakeLocator(
	calls: Call[],
	opts: {
		label?: string;
		waitForError?: Error;
		inspectResult?: {
			box: { x: number; y: number; width: number; height: number };
			kind: "arrow" | "pointer" | "text";
		};
	} = {},
): Locator {
	const loc = {
		filter(arg: unknown) {
			calls.push({ method: "filter", args: [arg] });
			return loc;
		},
		first() {
			calls.push({ method: "first", args: [] });
			return loc;
		},
		nth(index: number) {
			calls.push({ method: "nth", args: [index] });
			return loc;
		},
		async waitFor(arg: unknown) {
			calls.push({ method: "waitFor", args: [arg] });
			if (opts.waitForError) throw opts.waitForError;
		},
		async evaluate(_fn: unknown, arg?: unknown) {
			calls.push({ method: "evaluate", args: arg === undefined ? [] : [arg] });
			if (opts.inspectResult) return opts.inspectResult;
			return 0;
		},
		toString() {
			return opts.label ?? "fakeLocator()";
		},
	};
	return loc as unknown as Locator;
}

function makeFakePage(
	locOpts?: Parameters<typeof makeFakeLocator>[1],
): { page: Page; calls: Call[] } {
	const calls: Call[] = [];
	const loc = makeFakeLocator(calls, locOpts);
	const record =
		(method: string) =>
		(...args: unknown[]) => {
			calls.push({ method, args });
			return loc;
		};
	const page = {
		locator: record("locator"),
		getByRole: record("getByRole"),
		getByLabel: record("getByLabel"),
		getByPlaceholder: record("getByPlaceholder"),
		getByText: record("getByText"),
		getByTestId: record("getByTestId"),
		url: () => "https://example.test/app",
		mouse: {
			async move(x: number, y: number) {
				calls.push({ method: "mouse.move", args: [x, y] });
			},
			async down() {
				calls.push({ method: "mouse.down", args: [] });
			},
			async up() {
				calls.push({ method: "mouse.up", args: [] });
			},
		},
	} as unknown as Page;
	return { page, calls };
}

describe("describeTarget", () => {
	it("formats string selectors and Playwright Locators", () => {
		expect(describeTarget("#add")).toBe("#add");
		expect(describeTarget("text=Save")).toBe("text=Save");
		const fakeLoc = makeFakeLocator([], { label: "getByRole('button', { name: 'Save' })" });
		expect(describeTarget(fakeLoc)).toBe("getByRole('button', { name: 'Save' })");
	});

	it("formats every TargetSpec kind", () => {
		expect(describeTarget({ role: "button", name: "Save" })).toBe('button "Save"');
		expect(describeTarget({ role: "button" })).toBe("button");
		expect(describeTarget({ role: "button", name: /save/i })).toBe("button /save/i");
		expect(describeTarget({ label: "Email" })).toBe('label "Email"');
		expect(describeTarget({ label: /email/i })).toBe("label /email/i");
		expect(describeTarget({ placeholder: "Search..." })).toBe('placeholder "Search..."');
		expect(describeTarget({ text: "Sign in" })).toBe('text "Sign in"');
		expect(describeTarget({ testId: "submit" })).toBe('testId "submit"');
		expect(describeTarget({ testId: /^row-/ })).toBe("testId /^row-/");
		expect(describeTarget({ css: "#add" })).toBe("css #add");
	});

	it("includes nth index when provided", () => {
		expect(describeTarget({ role: "listitem", nth: 2 })).toBe("listitem [2]");
		expect(describeTarget({ css: ".row", nth: 0 })).toBe("css .row [0]");
		expect(describeTarget({ role: "button", name: "Delete", nth: 1 })).toBe('button "Delete" [1]');
	});
});

describe("resolveTarget", () => {
	it("resolves string selectors via page.locator and visible first()", () => {
		const { page, calls } = makeFakePage();
		resolveTarget(page, "#add");
		expect(calls).toEqual([
			{ method: "locator", args: ["#add"] },
			{ method: "filter", args: [{ visible: true }] },
			{ method: "first", args: [] },
		]);
	});

	it("keeps existing Locator without calling page methods", () => {
		const { page, calls } = makeFakePage();
		const locCalls: Call[] = [];
		const loc = makeFakeLocator(locCalls);
		resolveTarget(page, loc);
		expect(calls).toEqual([]);
		expect(locCalls).toEqual([
			{ method: "filter", args: [{ visible: true }] },
			{ method: "first", args: [] },
		]);
	});

	it("maps role specs with optional name, exact and nth", () => {
		const a = makeFakePage();
		resolveTarget(a.page, { role: "button" });
		expect(a.calls).toEqual([
			{ method: "getByRole", args: ["button"] },
			{ method: "filter", args: [{ visible: true }] },
			{ method: "first", args: [] },
		]);

		const b = makeFakePage();
		resolveTarget(b.page, { role: "button", name: "Save", exact: true, nth: 2 });
		expect(b.calls).toEqual([
			{ method: "getByRole", args: ["button", { name: "Save", exact: true }] },
			{ method: "filter", args: [{ visible: true }] },
			{ method: "nth", args: [2] },
		]);
	});

	it("maps label, placeholder and text specs with exact and nth", () => {
		const a = makeFakePage();
		resolveTarget(a.page, { label: "Email" });
		expect(a.calls).toEqual([
			{ method: "getByLabel", args: ["Email"] },
			{ method: "filter", args: [{ visible: true }] },
			{ method: "first", args: [] },
		]);

		const b = makeFakePage();
		resolveTarget(b.page, { label: "Email", exact: true, nth: 1 });
		expect(b.calls).toEqual([
			{ method: "getByLabel", args: ["Email", { exact: true }] },
			{ method: "filter", args: [{ visible: true }] },
			{ method: "nth", args: [1] },
		]);

		const c = makeFakePage();
		resolveTarget(c.page, { placeholder: "Search", exact: false, nth: 0 });
		expect(c.calls).toEqual([
			{ method: "getByPlaceholder", args: ["Search", { exact: false }] },
			{ method: "filter", args: [{ visible: true }] },
			{ method: "nth", args: [0] },
		]);

		const d = makeFakePage();
		resolveTarget(d.page, { text: /hello/i, exact: true });
		expect(d.calls).toEqual([
			{ method: "getByText", args: [/hello/i, { exact: true }] },
			{ method: "filter", args: [{ visible: true }] },
			{ method: "first", args: [] },
		]);
	});

	it("maps testId and css specs with optional nth", () => {
		const a = makeFakePage();
		resolveTarget(a.page, { testId: "submit" });
		expect(a.calls).toEqual([
			{ method: "getByTestId", args: ["submit"] },
			{ method: "filter", args: [{ visible: true }] },
			{ method: "first", args: [] },
		]);

		const b = makeFakePage();
		resolveTarget(b.page, { testId: /^row-/, nth: 3 });
		expect(b.calls).toEqual([
			{ method: "getByTestId", args: [/^row-/] },
			{ method: "filter", args: [{ visible: true }] },
			{ method: "nth", args: [3] },
		]);

		const c = makeFakePage();
		resolveTarget(c.page, { css: ".item", nth: 0 });
		expect(c.calls).toEqual([
			{ method: "locator", args: [".item"] },
			{ method: "filter", args: [{ visible: true }] },
			{ method: "nth", args: [0] },
		]);
	});
});

describe("Scene target handling", () => {
	const fakeRecorder = async () => ({ now: () => 0 }) as unknown as ScreencastRecorder;
	const fastPacing = { speed: 1000, beforeAction: 0, afterClick: 0, afterType: 0, aimDwell: 0, typeDelay: 0 };

	it("names the target via describeTarget in inspect() timeout errors", async () => {
		const { page } = makeFakePage({
			waitForError: new Error("locator.waitFor: Timeout 10000ms exceeded.\nCall log:\n  - waiting"),
		});
		const scene = new Scene(page, { width: 1280, height: 720 }, fakeRecorder, { pacing: fastPacing });
		await expect(scene.click({ role: "button", name: "Save" })).rejects.toThrow(
			'target not visible on https://example.test/app: button "Save" (locator.waitFor: Timeout 10000ms exceeded.)',
		);
	});

	it("distinguishes TargetSpec from Point in moveTo() and records readable labels", async () => {
		const { page, calls } = makeFakePage({
			inspectResult: { box: { x: 100, y: 100, width: 80, height: 32 }, kind: "pointer" },
		});
		const scene = new Scene(page, { width: 1280, height: 720 }, fakeRecorder, { pacing: fastPacing });

		await scene.moveTo({ x: 50, y: 60 });
		expect(calls.some((c) => c.method === "getByRole" || c.method === "locator")).toBe(false);
		expect(scene.actions[0]?.label).toBeUndefined();

		const target: Target = { role: "button", name: "Save" };
		await scene.moveTo(target);
		expect(calls.some((c) => c.method === "getByRole" && c.args[0] === "button")).toBe(true);
		expect(scene.actions[1]?.label).toBe('button "Save"');
	});

	it("distinguishes TargetSpec from { by } delta in scroll()", async () => {
		const { page, calls } = makeFakePage();
		const scene = new Scene(page, { width: 1280, height: 720 }, fakeRecorder, { pacing: fastPacing });

		await scene.scroll({ by: 300 }, { duration: 1 });
		expect(calls.find((c) => c.method === "locator")).toEqual({ method: "locator", args: ["html"] });

		calls.length = 0;
		await scene.scroll({ testId: "footer" }, { duration: 1 });
		expect(calls.slice(0, 3)).toEqual([
			{ method: "getByTestId", args: ["footer"] },
			{ method: "filter", args: [{ visible: true }] },
			{ method: "first", args: [] },
		]);
	});
});
