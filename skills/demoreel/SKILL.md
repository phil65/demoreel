---
name: demoreel
description: Make or improve a product demo video with demoreel (Playwright scenario -> auto cursor + auto zoom -> MP4 via OpenScreen). Use when asked to record a demo, screencast or walkthrough video of a web app, to show one on a laptop or phone in 3D with a moving camera, or to fix pacing, zoom or captions of one.
---

# demoreel: the demo video loop

Inspect the app first, write a scenario, dry-run it with `demoreel inspect`, record and render,
inspect a contact sheet instead of watching the video, tune, and repeat. Never judge a video
you have not inspected.

## 1. Inspect the URL (and log in if needed)

```bash
npx @phil65/demoreel login http://localhost:3000                     # if auth is required -> .demoreel/auth.json
npx @phil65/demoreel inspect http://localhost:3000 --screenshot page.png [--state .demoreel/auth.json]
```

Read the printed ARIA snapshot (YAML accessibility tree) to pick real, stable role/name or
selector targets before writing the scenario.

## 2. Write the scenario

```ts
import { defineScenario } from "@phil65/demoreel";

export default defineScenario({
	name: "checkout",
	viewport: { width: 1920, height: 1080 },
	// serve: "./app",       // serve a local static folder (relative to scenario) -> use `await scene.goto("/")`
	// redact: ["#api-key"], // CSS selectors blurred BEFORE frame 0 (stays blurred across zooms/scrolls/navigations)
	cssZoom: 1.5,            // only for pages whose layout you control; crisper text
	// trimIdle: true,       // cut dead time ({ ignoreFrames: true } for WebGL / rAF / spinner apps)
	async run(scene) {
		await scene.goto("http://localhost:3000/"); // or `await scene.goto("/")` when `serve` is set
		await scene.caption("Pay in two clicks", { duration: 2800 });
		await scene.click({ role: "button", name: "Add to cart" });
		await scene.select({ label: "Plan" }, "pro");
		await scene.drag({ css: "canvas" }, { dx: 180, dy: -60 }, { duration: 1000 });
		await scene.click("#checkout", { navigates: true });
		await scene.type({ label: "Card number" }, "4242 4242 4242 4242");
		await scene.zoom("#total", { depth: 3, duration: 2000, wait: true });
		await scene.highlight(".receipt", { duration: 1800, dim: true, badge: "Paid" });
	},
});
```

- Prefer structured accessibility targets (`{ role: "button", name: "Save" }`,
  `{ label: "Email" }`, `{ placeholder }`, `{ text }`, `{ testId }`, `{ css }`, optional
  `exact` / `nth`): `role` and `label` specs are the most stable choice and automatically
  produce readable default labels in `timeline.json`, `marks.json` and the sheet. Give
  important actions an explicit `label` when you want a shorter or clearer name.
- Use `scene.drag(from, toOrDelta, opts)` for sliders, 3D/WebGL canvas orbiting, and
  drag-and-drop (it records 60 Hz cursor telemetry so OpenScreen's cursor tracks the drag;
  raw `scene.page.mouse` does not). Use `scene.select(target, value, opts)` for `<select>`
  dropdowns instead of clicking them.
- Optional visual cues (all opt-in so demos stay clean):
  - `look: { showKeys: true }` (or `{ position, durationMs }` / per-step `scene.press("Control+K", { show: true })`)
    renders crisp shortcut keycap pills (`Ctrl + K`, `Esc`) as OpenScreen annotations (also toggleable via `demoreel rezoom --show-keys`).
  - `clickRipple: true` (or `{ color, size, durationMs }`) adds an expanding translucent ring at each click.
  - `scene.highlight(target, { dim: true, badge: "..." })` adds a spotlight backdrop dim and optional callout pill.
  - `redact: ["#api-key"]` on `defineScenario(...)` injects a blur stylesheet *before* frame 0 so secrets are never visible even on the opening frame; `scene.blur(target, { type: "blur" | "mosaic", mode?: "auto" | "dom" | "overlay" })` (alias `scene.redact()`) blurs mid-scenario (DOM Gaussian blurs stay locked through scrolling & zooms; defaults to `"end"`).
  - `scene.arrow(target, { direction: "down-right", color: "#ffcc00" })` draws a crisp camera-projected vector arrow pointing at an element.
  - `scene.image("./badge.png", { x, y, width, height })` and `look: { watermark: { src: "./logo.png", position: "bottom-right", width: 8, height: 8 } }` render image/logo overlays (`x`, `y`, `width`, `height` are **stage percentages `0..100`**, not pixels; default watermark is `10`×`8`, and relative `src` paths resolve from the scenario file).
  - `look: { captionAnimation: "fade" | "rise" | "pop" | "typewriter", showBlur: true, crop: { x, y, width, height } }` tune caption animations, blurred wallpaper backdrop, and frame crop.
  - `cursor: { size, clickBounce, smoothing, motionBlur, show }` tunes OpenScreen's rendered cursor (`size` is a **scale multiplier**, default `3`, typical `1.5–4`, NOT pixels — values >8 are clamped).
- `depth` is an **integer tier `1..6`**, not a raw zoom multiplier:
  `1 = 1.25x`, `2 = 1.5x`, `3 = 1.8x`, `4 = 2.2x`, `5 = 3x`, `6 = 5x`.
- One idea per caption, 2.5-3.5 s each; start the caption before the action it explains.
  Stick to clean ASCII in captions/labels when possible (some `framesheet` overlay fonts
  render emoji or em-dashes as missing glyphs).
- Navigation clicks need `navigates: true`.
- Name the file `*.scenario.ts` in an ESM package, `*.scenario.mts` otherwise.
- For logged-in apps, set `storageState: "./.demoreel/auth.json"` (relative to the scenario
  file) or pass `--state .demoreel/auth.json` on the CLI.
- **Skip slow boot/WASM spinners at frame 0**: recording starts on the first `scene.*` call.
  To open directly on the ready UI, call `await scene.page.goto(url)` and `waitForFunction`
  for app readiness before calling `scene.pause()` / `scene.caption()`.
- **WebGL / Canvas / continuous-rAF apps**: `trimIdle: { minMs: 1200, keepMs: 500, ignoreFrames: true }`
  ensures continuous background repaints or spinners do not block idle trimming of slow
  compute/build waits.
- **Dark UIs**: set `colorScheme: "dark"` and pair with a deep slate/indigo `look.wallpaper`
  gradient (e.g. `linear-gradient(135deg, #0b1022 0%, #1d2d5c 52%, #3a2368 100%)`) rather than
  bright default gradients.
- **Voiceover narration (`scene.say`)**: backed by `@phil65/anyvoice` (defaults to free `edge` TTS with SHA-256 disk caching; also supports `openai`, `openrouter` with native word timestamps, `gemini` with delivery `instructions`, `cartesia` and `elevenlabs` with native word timestamps, and `deepgram` Aura-2).
  - Set `voice: { provider: "edge", voice: "en-US-AndrewMultilingualNeural", speed: 1.05 }` on the scenario.
  - Chain short beats (`await scene.say("Welcome.")`) or narrate *while* acting (`await scene.say("Pick Bracket and orbit.", async (cue) => { await scene.click(...); await cue.at("orbit", -150); await scene.drag(...); })`) — `demoreel` automatically holds if actions finish faster than speech, prevents overlapping cues, protects voice cues from `trimIdle`, muxes AAC audio into the rendered MP4, and writes `<name>.vtt` subtitles (opt-in `captions: "burned"` draws balanced word-chunked captions on-video).
  - Always run `--dry-run` first so the SHA-256 voice cache is warmed (<1ms hits during real recording), and check the printed **voice lint** findings (`voice-overlap`, `voice-clipped-end`, `voice-longer-than-action`, `voice-long-cue`) alongside `framesheet` — that's how you verify audio pacing without listening to the MP4.
  - Override on the CLI/MCP without editing the scenario: `--voice-provider openai --voice nova` for studio final cuts, or `--no-voice` to test visuals silently.
- **Background music (`music`)**: accepts a local audio file (`"./bed.mp3"`), cached `https://` URL, or AI-generated instrumental track (`{ provider: "elevenlabs" | "gemini", prompt: "minimal upbeat lo-fi tech bed", volume: 0.18, duck: 0.3, fadeInMs: 800, fadeOutMs: 1500 }`, SHA-256 cached on disk). Automatically loops/trims to the rendered video length, fades in/out, and smoothly auto-ducks under `scene.say()` voiceover cues via `-c:v copy` (CLI/MCP overrides: `--music`, `--music-provider`, `--music-prompt`, `--no-music`).
- **AI / streaming apps**: mock only the LLM fetch/SSE boundary via `scene.page.evaluate(...)`
  or `page.route(...)` while keeping real client-side/WASM tools live — deterministic, fast,
  zero API cost, and authentic tool results.

## 3. Dry-run and inspect the scenario

Verify every selector and check the end state in a second (fast mode: no sleeps, no ffmpeg,
no output files):

```bash
npx @phil65/demoreel inspect checkout.scenario.ts --screenshot end.png
npx @phil65/demoreel run checkout.scenario.ts --dry-run
```

If a step fails, `demoreel inspect` reports the failing action index and error, and
still prints the ARIA snapshot (and writes `--screenshot`) at the moment of failure. Fix
broken selectors here before spending time recording.

## 4. Run

```bash
npx @phil65/demoreel run checkout.scenario.ts --out out/checkout      # record + render + sheet
npx @phil65/demoreel run checkout.scenario.ts --gif                   # also export palette-optimised GIF
npx @phil65/demoreel run checkout.scenario.ts --no-render             # fast: record only
npx @phil65/demoreel run checkout.scenario.ts --quality medium       # cheaper drafts
npx @phil65/demoreel gif out/checkout --width 960 --fps 12            # export README GIF from existing MP4
```

No GPU (CI, containers): software rendering is slow; draft with `--viewport 1280x720
--quality source` and render the final 1080p once (30 fps by default; `--fps 60` for smoother motion at twice the render time).

## 5. Inspect the contact sheet

```bash
npx @phil65/demoreel sheet out/checkout -n 16     # framesheet inspect <mp4> --marks marks.json
```

Read the printed findings, then look at `out/checkout/framesheet/sheet.png` (tiles with click
points, target boxes, zoom spans and captions drawn on, plus a timeline). Also read
`out/checkout/timeline.json` (actions with times and boxes, `zoomRegions`, `trimRegions`).
For dense zoomed UI (tool cards, charts, small text), also extract a full-resolution check
frame (`npx @phil65/demoreel frame out/checkout 12.5`) — contact-sheet thumbnails can
hide small error badges (`✕` vs `✓`), truncated text, or failed tool calls.

What to look for:

- **Caption covering the target** (framesheet `video-mark-overlap`): the caption box overlaps a
  target box while it is active. Fix: shift the caption in time, shorten it, or set
  `look.captionPosition` (`"auto"` already avoids active targets where it can).
- **Zoom on the wrong element / too tight / too loose**: the target box is not where the
  action happens, or the zoomed tile cuts off context the viewer needs. Fix: zoom onto a
  container with `data-demoreel-zoom` on it, `{ zoom: { context: 2 } }`, `{ zoom: { depth: 2 } }`,
  `{ zoom: false }`, an explicit `scene.zoom(...)`, or scenario `zoom.maxDepth`.
- **Dead time**: tiles marked duplicate / long static stretches in the timeline, gaps between
  actions after page loads, or slow typing in a small input (under 0.05% pixel change). Fix:
  `trimIdle: true` (or `{ ignoreFrames: true }` for rAF/WebGL apps), shorter `pause()`,
  higher `pacing.speed` / lower `pacing.typeDelay`, or a shorter typed prompt.
- **Too fast**: actions closer than ~0.8 s, captions shorter than ~2 s, zoom regions that
  last less than ~1.5 s (they flash). Fix: `pause()`, longer `duration`, `pacing.speed` < 1.
- **Pan/zoom ping-pong**: many short zoom regions alternating far apart. Fix: larger
  `mergeGapMs`, `maxDepth` lower, or one explicit `scene.zoom()` over the whole step.
- **Wrong state**: a tile shows an error page, a spinner, a failed tool badge, or an empty
  list. Wait for a specific success selector (not a generic `img` or container) before moving on.
- **Blank or black tiles** at the start/end: page not loaded at the first `goto`, or the
  ending hold is too short/long.

## 6. Tune without re-recording when you can

Zoom and idle changes do not need a new recording:

```bash
npx @phil65/demoreel rezoom out/checkout --max-depth 2 --hold 1200 --render
npx @phil65/demoreel rezoom out/checkout --trim-idle --idle-options '{"minMs":1500,"keepMs":700}' --render
npx @phil65/demoreel rezoom out/checkout --no-auto-zoom --render      # only explicit scene.zoom()
```

Changes to actions, captions, pacing, selectors or `look` need `demoreel run` again.

## 7. 3D stage (optional): devices and a moving camera

For a product-film look, show the recording on a laptop, phone or floating panel in a 3D studio.
Good for landing pages, launches and "works on desktop and phone"; keep the flat video for
tutorials where every detail must be readable.

```bash
npx @phil65/demoreel run demo.scenario.ts --stage          # or `stage: true` in the scenario
npx @phil65/demoreel stage out/demo                        # an existing recording, video or image
npx @phil65/demoreel stage scene.stage.json                # several screens, own camera
```

```json
{
  "$schema": "https://raw.githubusercontent.com/phil65/demoreel/main/schema/stage.schema.json",
  "screens": {
    "laptop": { "source": "./laptop.scenario.ts" },
    "phone": { "source": "./phone.scenario.ts", "startAt": "laptop:add task" }
  }
}
```

- Start without `camera`: it opens wide, follows the recorded actions screen by screen and closes
  wide. Add `camera` cues only to change that: `{ "at": "laptop:add task", "target": "add task" }`,
  `{ "at": "phone:start", "focus": "phone", "follow": true }`, `{ "at": "end", "focus": "all" }`.
- Refer to actions by label (`{ label: "add task" }` in the scenario), not by milliseconds, so the
  scene survives a re-recording. A wrong label prints the known ones.
- Record larger than the output (`viewport: 2560x1440, cssZoom: 2`; phones `780x1688, cssZoom: 2`)
  and act on warnings about magnified recordings or clicks outside the picture.
- Change the scene without recording again: edit `out/<name>/stage.json`, then
  `demoreel stage out/<name>` (or `--no-record` with the original file).
- MCP: `render_stage` takes the scene as data (`stage`) or a path (`stagePath`).

## 8. Repeat

Inspect -> dry-run -> run -> sheet -> fix the worst problem -> run again, until the sheet has no findings you can
fix and every tile shows what its caption says. Report the final MP4 path, its duration and
the sheet, and mention anything you could not fix.
