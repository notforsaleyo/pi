# nofs-hc-subagent

The `subagent` tool. Children run as interactive pi in herdr terminals under
the current pi terminal, named `<name>-<family>` (`reviewer-claude`,
`reviewer-gpt`; `-2`, `-3`... when the name is taken). You can watch or steer
them in herdr while they work. The tool waits for each child's final reply,
returns only that reply, and removes the terminal. Entries in one call run in
parallel.

The tool exists only when pi runs inside herdr (`HC_TERMINAL_ID`). Children
never get it.

## Calls

An entry starts from a project preset (`agent`) or defines a new subagent.
`role`, `tools`, `docs`, `model`, and `thinking` change a preset; without
`agent` they define the child, and `name` names its terminal.

- `role` replaces the preset's role.
- `tools`: plain names replace the preset's tools; a list of only
  `+name`/`-name` entries adjusts them (or pi's defaults when the preset has none).
- `docs` are attached in addition to the preset's.
- `model` and `thinking` fall back to the preset, then to `config.json`.

The role is written to a temporary file that pi appends to the child's system
prompt (`--append-system-prompt`); the file is removed when the child ends.

The tool description includes the project's `guidanceFile` (`config.json`),
read at session start, so project rules for delegation reach the parent.

## Presets

`<cwd>/.pi/agents/<name>.md`. The body is the child's role. Frontmatter keys,
all optional; other keys are ignored:

```yaml
---
description: Reviews a diff
model: opus                    # exact or loose; default from config.json
thinking: high                 # default from config.json
tools: read, grep, find, ls    # pi --tools; omitted = pi's default tools
docs: docs/a.md, docs/b.md     # attached as @file
doc-paths: docs/big.md         # listed in the task; the child reads them itself
---
```

The file name is the preset name. Lists are `a, b` or `[a, b]`.

## Models

A model may be named loosely. For "opus high" the parent passes model `opus`
and thinking `high`. The name is matched against the models pi can run right
now (`provider/id`): an exact id wins, otherwise every word must start a part
of the id. The newest match is used (`anthropic/claude-opus-5-5`); different
variants of the newest version (`gpt-6.2-sol`, `gpt-6.2-astra`) are reported as
ambiguous. The thinking level must be one the model supports. The family in the
terminal name is the first word of the id.

## Children

A child is pi started with:

- the `args` in `config.json` (`--no-session`, no skills, prompt templates,
  themes, or context files, project files ignored);
- `--no-extensions` plus only the `extensions` in `config.json` and `child.ts`;
- `PI_SUBAGENT_DEPTH=1`.

Its first message is the `doc-paths` list, the task, and `taskNote`. The
parent is told to write roles and tasks in `promptLanguage`.

When the child settles, `child.ts` writes its last assistant message to a
result file; that file marks completion. A child waiting on a dialog is shown
as blocked in the tool's progress and waited on.

## Files

| File | Role |
| --- | --- |
| `config.json` | language, task note, default model, guidance file, child args, extension allowlist |
| `index.ts` | tool registration, description, merging each call over its preset |
| `agents.ts` | reads presets; merges call tools |
| `models.ts` | loose model name -> newest exact id |
| `command.ts` | the child's pi command line and first message |
| `run.ts` | writes the role file, starts the child terminal, waits for the result, cleans up |
| `hc.ts` | herdr-core CLI calls |
| `launcher.mjs` | runs in the child terminal; starts pi with the job's argv and env |
| `child.ts` | loaded into children; writes the final reply |

Tests: `node --test models.test.ts command.test.ts`.
