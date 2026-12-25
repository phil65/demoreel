/**
 * The stage format: screens in 3D space plus a camera, as plain data. One schema for
 * `defineStage()`, `stage.json` files (`demoreel stage scene.json`), the scenario's `stage` option
 * and the MCP tool; `schema/stage.schema.json` is generated from it (`bun run schema`).
 */
import { z } from "zod";
import { DemoreelError } from "./env.ts";

export const STAGE_SCHEMA_URL = "https://raw.githubusercontent.com/phil65/demoreel/main/schema/stage.schema.json";

/** Names become the output file's: no path, no hidden file. */
export const FILE_STEM = /^[^./\\][^/\\]*$/;

const ms = z.number().min(0);
const moment = z
	.union([ms, z.string().min(1)])
	.describe(
		'Stage time in ms, or a recorded moment: an action\'s label ("add task"), "<screen>:<label>", "<screen>:start", "<screen>:end" or "end".',
	);
const offset = z.number().describe("Shift in ms relative to `at` (negative = earlier).");
const vec3 = z.tuple([z.number(), z.number(), z.number()]);

export const DEVICE_FRAMES = ["auto", "none", "laptop", "phone"] as const;

const look = {
	background: z
		.string()
		.regex(/^(dark|light|#[0-9a-fA-F]{6})$/, 'expected "dark", "light" or a "#rrggbb" colour')
		.optional()
		.describe('Studio: "dark" (default), "light", or a "#rrggbb" colour.'),
	reflection: z.number().min(0).max(1).optional().describe("How strongly the floor mirrors the devices (0-1)."),
	drift: z.number().min(0).max(4).optional().describe("Slow idle camera motion (default 1, 0 = none)."),
};

const cue = z
	.strictObject({
		at: moment,
		offset: offset.optional(),
		focus: z
			.string()
			.optional()
			.describe('Screen to look at, or "all" (default: the screen of `at` / `target`, else "all").'),
		target: z.string().optional().describe("Label of a recorded action: look at the element it used."),
		follow: z.boolean().optional().describe("Follow the recorded actions on the focused screen until the next cue."),
		zoom: z
			.number()
			.min(0.2)
			.max(8)
			.optional()
			.describe("1 = the whole screen fits the picture (default; 1.8 with `target`)."),
		yaw: z.number().min(-75).max(75).optional().describe("Camera angle in degrees; positive looks from the right."),
		pitch: z.number().min(-20).max(75).optional().describe("Camera angle in degrees; positive looks from above."),
	})
	.describe("The camera glides to this view at the given moment (and arrives just in time for a labelled action).");

const camera = z
	.union([z.literal("auto"), z.array(cue).min(1)])
	.describe('"auto" (default): opening shot, follow the recorded actions screen by screen, closing shot.');

const device = {
	frame: z
		.enum(DEVICE_FRAMES)
		.optional()
		.describe('Device around the screen (default "auto": phone if upright, else laptop).'),
	gloss: z.number().min(0).max(1).optional().describe("Glass reflection at flat viewing angles (default 0.5)."),
	cursor: z.boolean().optional().describe("Draw the mouse cursor (default: yes, but not on phones)."),
};

const screen = z.strictObject({
	source: z
		.string()
		.min(1)
		.describe("Scenario file (recorded first), demoreel output directory, video or image; relative to the stage file."),
	...device,
	startAt: moment
		.optional()
		.describe(
			'When the recording starts playing (default 0), e.g. 2200 or "laptop:add task" (once that action is done).',
		),
	startOffset: offset.optional().describe("Shift in ms relative to `startAt`."),
	position: vec3
		.optional()
		.describe("Where the device stands: [x, y, z], floor y = 0 (default: arranged automatically)."),
	yaw: z.number().optional().describe("Turns the device (degrees)."),
	scale: z.number().min(0.1).max(5).optional(),
});

const music = z.union([
	z.string(),
	z.looseObject({
		src: z.string().optional(),
		provider: z.enum(["elevenlabs", "gemini"]).optional(),
		prompt: z.string().optional(),
	}),
]);

export const stageSchema = z.strictObject({
	$schema: z.string().optional(),
	name: z
		.string()
		.regex(FILE_STEM, "expected a plain file name")
		.optional()
		.describe("Output file stem (default: the stage file's name)."),
	size: z
		.strictObject({ width: z.number().int().min(64).max(3840), height: z.number().int().min(64).max(3840) })
		.optional()
		.describe("Output size in px (default 1920x1080)."),
	...look,
	screens: z
		.record(z.string().regex(/^[A-Za-z][\w-]*$/, "screen names are letters, digits, - and _"), screen)
		.refine((s) => Object.keys(s).length > 0, "a stage needs at least one screen")
		.refine((s) => !("all" in s) && !("end" in s), '"all" and "end" are reserved names')
		.describe("The screens, left to right."),
	camera: camera.optional(),
	captions: z
		.array(
			z.strictObject({
				text: z.string().min(1),
				at: moment,
				offset: offset.optional(),
				duration: z.number().min(100).optional(),
			}),
		)
		.optional()
		.describe("Extra captions (the recordings' own captions are always shown)."),
	durationMs: z.number().min(100).optional().describe("Length of the video (default: until the last recording ends)."),
	music: music
		.optional()
		.describe("Music bed: file, URL or config, as in a scenario (default: that of the first recording with one)."),
});

/** The `stage` option of a scenario: the same settings for its single screen. */
export const scenarioStageSchema = z.strictObject({
	size: stageSchema.shape.size,
	...look,
	...device,
	camera: camera.optional(),
});

export type StageSpec = z.infer<typeof stageSchema>;
export type StageScreen = z.infer<typeof screen>;
export type StageCue = z.infer<typeof cue>;
export type StageMoment = z.infer<typeof moment>;
export type ScenarioStage = z.infer<typeof scenarioStageSchema>;

/** Identity helper that gives TypeScript stage files type checking and completion. */
export function defineStage(s: StageSpec): StageSpec {
	return s;
}

function check<T>(schema: z.ZodType<T>, data: unknown, what: string): T {
	const r = schema.safeParse(data);
	if (r.success) return r.data;
	const lines = r.error.issues.map((i) => `${i.path.join(".") || "(top level)"}: ${i.message}`);
	throw new DemoreelError(`${what} is not valid:\n  ${lines.join("\n  ")}`);
}

export const parseStage = (data: unknown, what = "stage"): StageSpec => check(stageSchema, data, what);
export const parseScenarioStage = (data: unknown): ScenarioStage => check(scenarioStageSchema, data, "scenario.stage");

/** Name of the only screen of a scenario's `stage`. */
export const SCENARIO_SCREEN = "screen";

/** Expands a scenario's `stage` option (`true` = defaults) into a full stage. */
export function scenarioStage(name: string, option: true | ScenarioStage, source = "."): StageSpec {
	const { frame, gloss, cursor, ...rest } = option === true ? {} : parseScenarioStage(option);
	const device = {
		...(frame ? { frame } : {}),
		...(gloss !== undefined ? { gloss } : {}),
		...(cursor !== undefined ? { cursor } : {}),
	};
	return { name, ...rest, screens: { [SCENARIO_SCREEN]: { source, ...device } } };
}

/** JSON Schema of stage files. */
export function stageJsonSchema(): Record<string, unknown> {
	const { $schema, ...schema } = z.toJSONSchema(stageSchema, { io: "input" }) as Record<string, unknown>;
	return { $schema, $id: STAGE_SCHEMA_URL, title: "demoreel stage", ...schema };
}
