# Possible next steps

Ideas, not commitments. Try the 3D stage (1.1.0) on a real project first and let that decide what
comes next.

## 3D stage: features

- **Live recording of connected pages.** Screens are separate clips today, lined up with `startAt`.
  For chat, collaborative editing or a phone as remote control, record two Playwright pages at once
  on one clock. `ScreencastRecorder` sets its own `t0` per page, so they need a shared one. The stage
  format can stay as it is; only how clips are recorded changes.
- **Preview for the camera.** A local page to orbit, scrub and copy the view back as a camera cue,
  instead of guessing `yaw` / `pitch` / `zoom`. `stage.json` is plain data, so it can read and write it.
- **More device frames**: browser window, tablet, monitor. Dimensions go into `DEVICES` in
  `src/stage-camera.ts`, the model into `buildDevice()` in `renderer/stage.ts`.
- **YAML stage files**, if JSON turns out to be tedious by hand (same schema, needs a parser).
- **OpenScreen's tilt presets for flat videos**: `rotationPreset` (`iso`, `left`, `right`) on zoom
  regions exists in the vendored exporter, demoreel does not expose it.

## 3D stage: known gaps

- **Captions can cover the lower part of a phone** when it fills the picture. Automatic placement
  only avoids elements that are being used at that moment.
- **The CPU copy fallback on Linux is untested on an affected machine.** `directCopyWorks()` in
  `renderer/stage.ts` decides at startup; so far the fast path worked everywhere it ran.
- **Software rendering is slow**: about 140 s for a 17 s draft at 640x360 and 15 fps with two
  screens, on a busy machine. Most of it is drawing the screen content.
- **Reading frames back from the GPU** was the largest part of the render time when last profiled.
  Asynchronous readback (pixel buffer objects) could help; measure first.
- `look.crop` is ignored on a stage (the run prints a warning).

## Not planned

- A markup language of its own: scenarios are TypeScript, stages are plain data.
- A general 3D editor (model import, physics, particles, custom shaders).
- Changes to `vendor/openscreen/`, or 3D data in `.openscreen` projects.
