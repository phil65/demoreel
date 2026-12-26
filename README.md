# demoreel

Scripted product demo videos ("videos as code"). Write a short Playwright scenario, and
demoreel records it in headless Chromium, adds a smooth cursor and automatic zoom onto
whatever you click or type into, and renders an MP4 with
[OpenScreen](https://github.com/siddharthvaddem/openscreen)'s own exporter. No screen
recorder, no editing timeline: change the script, run it again.

![demo: recorded, zoomed and rendered by demoreel](docs/assets/local-demo.gif)

[MP4 (960px)](docs/assets/local-demo.mp4) · contact sheet with marks (made by
[framesheet](https://github.com/phil65/framesheet) from `marks.json`):

![contact sheet of the demo video with click, target, zoom and caption marks](docs/assets/local-demo-sheet.png)

```ts
import { defineScenario } from "@phil65/demoreel";

export default defineScenario({
	name: "add-task",
	serve: "./demo-app", // or skip this and scene.goto("https://your.app")
	viewport: { width: 1920, height: 1080 },
	cssZoom: 1.5,
	async run(scene, { baseUrl }) {
		await scene.goto(`${baseUrl}/`);
		await scene.caption("Add a task in seconds", { duration: 3000 });
		await scene.type("#title", "Ship the demo video");
		await scene.click("#add", { label: "add task" });
		await scene.highlight("#count");
	},
});
```

```bash
npx @phil65/demoreel run add-task.scenario.ts
# out/add-task/add-task.mp4, .openscreen project, timeline.json, marks.json, contact sheet
```

## Install

```bash
npm install -D @phil65/demoreel playwright
npx playwright install chromium      # Linux CI: npx playwright install --with-deps chromium
# ffmpeg with libx264 on PATH (or DEMOREEL_FFMPEG=/path/to/ffmpeg):
sudo apt install ffmpeg              # macOS: brew install ffmpeg
npx @phil65/demoreel doctor                  # checks Chromium, ffmpeg, GPU, framesheet
```

- Node >= 22 or Bun. TypeScript scenarios run natively on Bun and Node >= 22.18
  (type stripping; erasable syntax only). On older Node install `tsx` or `jiti` next to
  the scenario (demoreel picks them up) or write the scenario as `.mjs`. In a package
  without `"type": "module"`, name TypeScript scenarios `*.mts`.
- `playwright` (or `playwright-core`) is a peer dependency; demoreel uses its Chromium.
- **GPU recommended.** Rendering runs OpenScreen's WebGL (Pixi) + WebCodecs pipeline in
  headless Chromium. demoreel probes for a hardware GL backend (Vulkan / GL on Linux, Metal
  on macOS, D3D11 on Windows) and falls back to SwiftShader with a warning. Rough numbers
  for a 17 s demo: 1080p30 (default) about 77 s on an integrated AMD GPU, 1080p60 about 130 s, 720p30 about 35 s; software
  rendering is 10-20x slower (fine for 640x360 drafts and CI, slow for 1080p).

## CLI

```
demoreel run <scenario.ts|js>     record, write project, render MP4, contact sheet
    --out DIR  --no-render  --gif  --dry-run  --state FILE  --fps 30  --quality medium|good|source
    --[no-]gpu  --trim-idle  --speed 1.5  --viewport 1280x720  --headed  -n 12  --framesheet auto|off
    --stage (3D, see below; --no-stage: flat)
demoreel inspect <url|scenario>   ARIA snapshot (+ optional --screenshot) of a page or scenario end state
    --screenshot FILE  --state FILE  --viewport 1280x800  --headed
demoreel login <url>              sign in in headed Chromium and save storageState (default .demoreel/auth.json)
    --state FILE  --viewport 1280x800
demoreel stage <stage.json|ts|outdir|video>  one or more recordings on devices in 3D, with a moving camera
    --out DIR  --no-record  --frame laptop|phone|none  --background dark|light|#rrggbb  --size 1920x1080
    --state FILE  --no-music  --gif  --fps 30  --[no-]gpu
demoreel render <project.openscreen> [--out FILE.mp4 --fps --quality --[no-]gpu]
demoreel rezoom <outdir>          re-derive zooms / idle cuts / keycaps / marks from timeline.json
    --max-depth 4  --lead 350  --hold 800  --no-auto-zoom  --options JSON
    --trim-idle  --idle-options '{"minMs":1500,"keepMs":600,"mode":"speed"}'  --show-keys  --render
demoreel validate <project>       OpenScreen's validateProjectData / normalizeProjectEditor
demoreel sheet <video|outdir>     framesheet inspect --marks marks.json, else ffmpeg tiles
demoreel frame <video|outdir> <sec> [--out FILE.png]  extract one full-res PNG frame for review
demoreel gif <video|outdir>       [--out FILE.gif --width 960 --fps 12]  two-pass palette README GIF
demoreel mcp                      start the official MCP server over stdio
demoreel init [dir] [--url URL] [--js]   scaffold a scenario (+ a demo app to record)
demoreel doctor                   environment check
```

Each run writes into `out/<name>/`:

| file | what |
| --- | --- |
| `<name>.mp4` | the rendered video (with muxed AAC audio when `scene.say()` is used) |
| `<name>.vtt` | WebVTT subtitles aligned to the rendered video (when `scene.say()` is used) |
| `<name>.openscreen` | OpenScreen v2 project: open it in the OpenScreen app to tweak by hand, then `demoreel render` |
| `recording.mp4` + `.cursor.json` | raw CFR recording and cursor telemetry (OpenScreen's sidecar format) |
| `timeline.json` | what happened when: actions with target boxes, zoom / trim regions, captions, timings |
| `marks.json` | the same in [framesheet's marks format](https://github.com/phil65/framesheet/blob/main/schema/marks.schema.json), in rendered-video coordinates |
| `framesheet/` or `<name>.sheet.png` | contact sheet for review |

## 3D stage: devices and a moving camera

Show the recording on a laptop, a phone or a floating panel in a small studio, filmed by a camera
that follows the recorded clicks:

![laptop and phone on a 3D stage, the camera moves between them](docs/assets/stage-demo.webp)

[MP4](docs/assets/stage-demo.mp4) · made from
[examples/stage/laptop-and-phone.stage.json](examples/stage/laptop-and-phone.stage.json)

```bash
npx @phil65/demoreel run add-task.scenario.ts --stage     # any scenario, no changes needed
npx @phil65/demoreel stage out/add-task                   # an existing recording, no re-recording
npx @phil65/demoreel stage clip.mp4 --frame phone         # any video or image
```

Set it in the scenario with `stage: true`, or with options: `stage: { frame: "laptop", background: "light" }`.

**Several screens** are described in a stage file. It is plain data: JSON (with completion through
`$schema`), or the same object in TypeScript via `export default defineStage({ ... })`.

```json
{
  "$schema": "https://raw.githubusercontent.com/phil65/demoreel/main/schema/stage.schema.json",
  "screens": {
    "laptop": { "source": "./laptop.scenario.ts" },
    "phone": { "source": "./phone.scenario.ts", "startAt": "laptop:add task" }
  },
  "camera": [
    { "at": 0, "focus": "all", "yaw": -18 },
    { "at": 1200, "focus": "laptop", "follow": true },
    { "at": "phone:start", "focus": "phone" },
    { "at": "phone:complete", "target": "complete", "zoom": 2 },
    { "at": "end", "focus": "all", "yaw": 14 }
  ]
}
```

```bash
npx @phil65/demoreel stage demo.stage.json                # records both, renders out/demo/demo.mp4
npx @phil65/demoreel stage demo.stage.json --no-record    # after editing the scene: reuse the recordings
```

| `screens.<name>` | |
| --- | --- |
| `source` | scenario file (recorded first), demoreel output directory, video or image |
| `frame` | `auto` (phone if upright, else laptop), `laptop`, `phone`, `none` (a floating panel) |
| `startAt`, `startOffset` | when it starts playing: ms, `"laptop:add task"` (once that action is done), `"laptop:end"`. Before that it shows its first frame, afterwards its last one |
| `cursor`, `gloss` | draw the cursor (default: not on phones), glass reflection `0..1` |
| `position`, `yaw`, `scale` | override the automatic arrangement (left to right in the order given) |

| `camera[]` | |
| --- | --- |
| `at`, `offset` | ms, an action's label (the camera arrives in time for it), `"<screen>:start"`, `"<screen>:end"`, `"end"` |
| `focus` | a screen, or `all` |
| `target` | label of an action: look at the element it used |
| `follow` | follow the recorded actions on that screen until the next cue |
| `zoom`, `yaw`, `pitch` | `1` fits the screen; angles in degrees (from the right / from above) |

Without `camera` (or with `"auto"`) the camera opens wide, follows the actions screen by screen and
closes wide. Other settings: `size` (default 1920x1080), `background` (`dark`, `light`, `"#rrggbb"`),
`reflection`, `drift`, `captions`, `durationMs`, `music`, `name`.

Good to know:

- Captions, keycaps and the watermark stay flat and sharp on top; cursor, arrows, blurs and images
  stick to the screen. Voiceover, music and `trimIdle` work as usual. `look`'s wallpaper, padding
  and crop belong to the flat video and are not used. Blurs, arrows and images given in percent keep
  their place on the recording; in a scenario that sets `stage` they are percent of the recording itself.
- `marks.json` holds positions as seen by the 3D camera, so contact sheets and framesheet checks
  keep working. The run prints a warning if a click happens outside the picture.
- The camera gets close to the screen: record larger than the output for crisp text, e.g.
  `viewport: { width: 2560, height: 1440 }, cssZoom: 2`. The automatic camera keeps its distance
  if a recording is too small; your own cues only get a warning.
- The result is `<name>.mp4` plus a resolved `stage.json`: edit that and run
  `demoreel stage out/<name>` to render again without recording. Your own stage file is
  never changed. An `.openscreen` project cannot
  hold a 3D scene; each recording still has its own flat one.
- Recordings are separate clips on a shared clock; two pages are not recorded live together.

## Scene API

| method | does |
| --- | --- |
| `goto(url)` | navigate (the first call starts the recording) |
| `click(target, { zoom, label, navigates })` | eased cursor travel, aim, click; zooms by default |
| `select(target, value, { zoom, label })` | move to a `<select>` and pick an option cleanly |
| `drag(from, to \| { dx, dy }, { duration, zoom })` | 60 Hz cursor-tracked drag (3D canvases, sliders, drag-and-drop) |
| `type(target, text, { clear, zoom, secret })` | click into a field and type with human-ish timing; passwords and one-time codes (and any text with `secret: true`) are not written to `timeline.json` |
| `hover(target, { dwell, zoom })` | move there and rest (no zoom unless asked) |
| `moveTo(target \| {x, y})` | move the cursor, nothing else |
| `scroll(target \| { by: px })` | smooth scroll (the page or the target's scroll container; `by` also in a page whose content scrolls in a container) |
| `press(key, { show, duration })` | keyboard shortcut (Playwright syntax); optional keycap HUD pill |
| `pause(ms)` | wait |
| `caption(text, { duration, wait, animation })` | caption overlay (an OpenScreen text annotation, sharp at any zoom; optional `fade` / `rise` / `pop` / `typewriter` animation) |
| `say(text, [opts], [fn])` | voiceover narration via `@phil65/anyvoice` (free Edge TTS by default, OpenAI, OpenRouter, ElevenLabs, Gemini, Cartesia, Deepgram); supports `say(text, async (cue) => { await cue.at("word"); ... })` + `.vtt` subtitles |
| `zoom(target, { depth, duration, context, wait })` | explicit zoom (integer tier `1..6`: 1.25x..5x) overriding auto zooms |
| `highlight(target, { duration, color, dim, badge, zoom })` | outline with optional spotlight dim backdrop and callout badge |
| `blur(target, { type, shape, intensity, mode, duration })` | blur or pixelate (`type: "mosaic"`) sensitive UI elements (alias `redact()`; DOM Gaussian blurs track scroll & zoom automatically; defaults to `"end"`) |
| `arrow(target, { direction, color, duration })` | draw a crisp camera-tracked OpenScreen vector arrow pointing at an element |
| `image(src, { x, y, width, height, duration })` | overlay a local PNG/JPG/SVG/WebP image or `data:image/...` URL on the rendered canvas |

`target` is a structured accessibility-first spec (`{ role, name?, exact?, nth? }`,
`{ label, exact?, nth? }`, `{ placeholder, exact?, nth? }`, `{ text, exact?, nth? }`,
`{ testId, nth? }`, `{ css, nth? }`), a CSS / Playwright selector string, or a `Locator` — e.g.
`scene.click({ role: "button", name: "Save" })`. The first visible match (or `nth` visible match
when given) is used and scrolled into view if needed; structured targets also produce readable
default labels in `timeline.json` and `marks.json`. `scene.page` is the raw Playwright page.

Scenario options: `viewport`, `cssZoom` (crisper text: lay out at a smaller size and scale
up), `serve` (static dir served at `ctx.baseUrl`, so `scene.goto("/")` works directly), `redact` (CSS selectors blurred before frame 0), `storageState` (Playwright storageState
JSON, relative to the scenario file), `colorScheme`, `seed`, `pacing`
(`speed`, `beforeAction`, `afterClick`, `typeDelay`, ...), `zoom` (see below), `look`
(`wallpaper`, `padding`, `borderRadius`, `shadowIntensity`, `showBlur`, `crop`, `aspectRatio`,
`captionPosition`, `captionFontSize`, `captionAnimation`, `showKeys`, `watermark`), `cursor` (`size`, `clickBounce`, `smoothing`, `motionBlur`,
`show`), `stage` (see [3D stage](#3d-stage-devices-and-a-moving-camera)), `clickRipple`, `trimIdle` (`true` or `{ minMs, keepMs, mode, speed, ignoreFrames }`),
`voice` (`{ provider: "edge" | "openai" | "openrouter" | "elevenlabs" | "gemini" | "cartesia" | "deepgram", voice, model, language, speed, pitch, volume, instructions, gapMs, padMs, captions: "vtt" | "burned" | "off", cacheDir }`),
`music` (`"./bed.mp3"`, `"https://..."`, or `{ src?, provider?: "elevenlabs" | "gemini", prompt?, model?, instrumental?, volume?, duck?, fadeInMs?, fadeOutMs?, loop?, startOffsetMs?, cacheDir? }`).

### Voiceover narration (`scene.say`)

Add synced voiceover with zero API keys (defaults to free Microsoft Edge Neural TTS via `@phil65/anyvoice`, with SHA-256 disk caching so re-runs only synthesize edited lines):

```ts
export default defineScenario({
	name: "checkout",
	voice: { provider: "edge", voice: "en-US-AndrewMultilingualNeural", speed: 1.05 },
	async run(scene) {
		await scene.goto("http://localhost:3000/");
		// Standalone beat: holds automatically for the exact spoken duration
		await scene.say("Welcome — let's check out in two clicks.");
		// Narrate while acting: holds if actions finish faster than speech, never overlaps
		await scene.say("Pick the Pro plan and click Checkout.", async (cue) => {
			await cue.at("Pro", -150);
			await scene.select({ label: "Plan" }, "pro");
			await cue.at("Checkout", -150);
			await scene.click({ role: "button", name: "Checkout" });
		});
	},
});
```

- `demoreel run --dry-run` warms the SHA-256 voice cache and reports per-cue spoken durations before recording.
- `trimIdle` automatically keeps every voice cue intact while cutting dead silence between beats.
- `demoreel render` / `demoreel rezoom --render` stream-copy the OpenScreen H.264 video (`-c:v copy`), mux all cues into AAC audio at post-trim timestamps, and write `<name>.vtt`.
- Override provider or voice at run time without editing the scenario: `--voice-provider openai --voice nova` or `--no-voice`.

### Background music (`music`)

Layer a local track, cached HTTP(S) URL, or AI-generated instrumental bed (ElevenLabs Music via `ELEVENLABS_API_KEY` or Google Lyria via `GEMINI_API_KEY`). Tracks automatically loop/trim to the rendered duration, fade in/out cleanly, and **auto-duck smoothly under `scene.say()` voiceover cues** in the same `-c:v copy` ffmpeg pass:

```ts
export default defineScenario({
	name: "launch",
	// Static file or URL (cached on disk):
	music: { src: "./bed.mp3", volume: 0.18, duck: 0.3, fadeInMs: 800, fadeOutMs: 1500 },
	// Or AI-generated (SHA-256 cached by prompt + 5s duration bucket):
	// music: { provider: "elevenlabs", prompt: "minimal upbeat lo-fi synth, instrumental" },
	// music: { provider: "gemini", prompt: "warm clean acoustic tech background" },
	async run(scene) { /* ... */ },
});
```

Override on the CLI or MCP without editing the scenario: `--music ./bed.mp3`, `--music-provider elevenlabs --music-prompt "..."`, or `--no-music` (works on both `run` and `render`).

Library: `recordScenario`, `dryRunScenario`, `resolveStorageState`, `deriveZoomRegions`,
`deriveIdleRegions`, `buildProject`, `buildCursorData`, `buildMarks`, `renderProject`,
`validateProject`, `defineStage`, `loadStage`, `renderStage`, `rezoom`, `reviewSheet`, `extractFrame`, `exportGif`, `createMcpServer`,
all typed (`dist/index.d.ts`).

### Inspect before you script

Before recording, inspect a URL to see its ARIA tree (and optionally save a PNG) so you can
pick exact role/name or text targets without guessing:

```bash
npx @phil65/demoreel inspect https://your.app --screenshot page.png
```

Then validate a scenario with a fast dry run (no sleeps, no cursor animation, no ffmpeg, no
output files):

```bash
npx @phil65/demoreel inspect demo.scenario.ts --screenshot end.png   # dry-run + end-state ARIA snapshot
npx @phil65/demoreel run demo.scenario.ts --dry-run                  # dry-run with per-action summary
```

If a step fails, `demoreel inspect` reports which action failed and still prints the ARIA
snapshot (and writes `--screenshot`) at the moment of failure.

### Logged-in apps

Save a Playwright `storageState` once in a headed browser, then reuse it across inspections
and recordings:

```bash
npx @phil65/demoreel login https://your.app                          # saves .demoreel/auth.json
npx @phil65/demoreel inspect https://your.app --state .demoreel/auth.json
npx @phil65/demoreel run demo.scenario.ts --state .demoreel/auth.json
```

Or set `storageState: ".demoreel/auth.json"` in `defineScenario({ ... })` (resolved relative
to the scenario file; `--state` overrides it relative to cwd). Add `.demoreel/` to
`.gitignore` — it holds session cookies.

## How cursor and zoom are derived

- **Cursor**: every Scene action moves the real mouse along an eased, slightly arced Bezier
  path (duration from Fitts' law, seeded jitter, so re-runs look the same). Positions are
  sampled at ~60 Hz on the recording clock (CDP screencast frame timestamps) with cursor type
  (arrow / pointer / text from the element's CSS) and click events, and written as OpenScreen
  cursor telemetry. OpenScreen draws the cursor in the export (smoothing, click bounce,
  motion blur), so it stays sharp under zoom.
- **Zoom**: each click / type (and hover with `zoom: true`) records the target's bounding box.
  The depth is the deepest of OpenScreen's six levels (1.25x to 5x) at which the box still
  fits 80% of the view width and 50% of its height (capped by `zoom.maxDepth`, default 3).
  Regions start `leadMs` before the cursor arrives (OpenScreen eases in over ~1.5 s), hold
  `holdMs` after the action, merge with the next action when the union still zooms, and
  otherwise chain so OpenScreen pans instead of zooming out and in. Scrolls and navigation end
  a zoom. The focus is converted to OpenScreen's stage coordinates (padding included) and
  clamped so a zoomed view never shows wallpaper.
- **Anchors**: put `data-demoreel-zoom` on a container to zoom onto the container whenever an
  action targets something inside it (`="2"` forces depth 2, `="off"` disables zoom there).
- **Trim idle** (`trimIdle: true` or `--trim-idle`): stretches with no action, cursor motion,
  caption, zoom transition or visual change are cut to `keepMs` with OpenScreen trim regions
  (or sped up with `mode: "speed"`). `timeline.json` keeps recording times; `marks.json`
  uses output times.
- **Captions** sit at the bottom unless that would cover a target active at the time; then
  they move to the top (`look.captionPosition: "auto"`, or force `"top"` / `"bottom"`).

## Agent loop & MCP server

`timeline.json` + `marks.json` make the output checkable without watching the video:
`demoreel sheet out/<name>` runs `framesheet inspect <video> --marks marks.json` (framesheet
on PATH, in `node_modules`, or via `uvx framesheet`) which draws clicks, targets, zooms and
captions onto the tiles and flags e.g. captions covering a target. Use `demoreel frame out/<name> 12.5`
to pull a single full-resolution PNG when inspecting dense UI, and iterate with `demoreel rezoom`
(no re-recording) and `demoreel render`.

### MCP server (Claude Desktop, Cursor, Antigravity, Contexter, etc.)

demoreel ships an official MCP server (`@modelcontextprotocol/server`) over stdio that returns
inline PNG screenshots, contact sheets, and full-res frames plus live render progress notifications:

```json
{
  "mcpServers": {
    "demoreel": {
      "command": "npx",
      "args": ["-y", "@phil65/demoreel", "mcp"]
    }
  }
}
```

Tools exposed: `doctor`, `inspect_page`, `dry_run_scenario`, `run_scenario`, `render_stage`, `rezoom`,
`inspect_frame`, and `export_gif`.

### Agent skill

Install the bundled skill ([skills/demoreel/SKILL.md](skills/demoreel/SKILL.md)) into Claude Code,
Cursor, Codex, or Antigravity:

```bash
npx skills add phil65/demoreel
```

## Limitations

- **No HiDPI capture**: Chromium's screencast delivers frames in CSS pixels and ignores
  `deviceScaleFactor`. Use `cssZoom` (pages you control) or a larger viewport for crisp text.
- **Real-time recording**: a scenario takes as long as the video (plus encode and render).
- **GPU recommended** for rendering (see above).
- On Linux the OpenScreen GUI's preview does not show the cursor overlay for imported projects;
  the export (and demoreel's render) does.
- Audio, webcam overlays and multi-tab recordings are not supported.

## License

MIT. The prebuilt renderer bundles unmodified [OpenScreen](https://github.com/siddharthvaddem/openscreen)
code (MIT) and npm packages listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)
(licence texts in `licenses/`).
