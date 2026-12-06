# demoreel Agent Usability Eval

Dogfoods `demoreel` + `skills/demoreel/SKILL.md` by giving cheap OpenRouter models an isolated workspace (`eval/app/`) and logging **every LLM turn, tool call, raw argument, error, file revision, and contact sheet PNG**.

## Usage

```bash
export OPENROUTER_API_KEY=...
npm run build:lib

# Default cheap lineup (MCP mode, sequential)
npm run eval

# Pick models / mode / task (`tasklet` or dark-mode `canvas` with drag + background music)
npm run eval -- --models google/gemini-3.1-flash-lite,anthropic/claude-haiku-5.5 --mode mcp --task tasklet
npm run eval -- --task canvas --mode cli --max-turns 14
```

## Outputs (`eval/out/<timestamp>/`, gitignored)

- `report.md` — side-by-side scorecard (pass/fail, turns, tool errors, retries, cost, voice lint, marks, exact error log)
- `<model>/trace.jsonl` — verbatim JSONL log of every LLM turn and tool call (inputs, outputs, errors, latency, tokens, USD cost)
- `<model>/versions/v01-*.ts` — every file revision the agent wrote
- `<model>/captures/` — PNG screenshots / contact sheets returned to the model
- `<model>/workspace/` — rendered MP4, `.openscreen` project, `timeline.json`, `marks.json`, `.vtt`, and contact sheet
