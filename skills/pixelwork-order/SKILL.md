---
name: pixelwork-order
description: Order pixel art or animation from the pixelwork repository while working in another project (DAYLIGHT, foggy-station, ...), then review it and show it to the user. Use when the user wants game art drawn, redrawn, or animated from outside pixelwork (e.g. "pixelwork에 맡겨", "pixelwork랑 협업해서", "캐릭터 시트 다시 그려줘", "배경 그려줘"). Not for sessions already inside pixelwork.
---

# Ordering art from pixelwork

Art is made in the pixelwork repository, by a subagent that follows that repository's own rules.
You pass on the request, check the result, and show it. How to make the art is pixelwork's decision.

## Find pixelwork

Read `LOCAL.md` beside this file first. It holds this computer's path to pixelwork and is not in Git:

```
pixelwork: <absolute path>
```

If the file or that folder does not exist, do not guess or search for it. Ask the user for the path,
then save it in `LOCAL.md`.

## Order

Call `subagent` with the model and thinking level of the current session (`PI_PROVIDER`/`PI_MODEL`,
`PI_REASONING_LEVEL`) unless the user names others. Pass them explicitly; the tool's default is a
different model.

The worker sees neither this conversation nor any project's instructions, so the task must contain:

- Where to work: the absolute path from `LOCAL.md`, and to read its `AGENTS.md` and `docs/WORKFLOW.md`
  first and follow them. Use absolute paths; its shell may start elsewhere.
- The user's request, with their words about look and feel quoted as they said them. Mark anything
  you add as your own suggestion, which the worker may drop.
- Paths of the images the user gave, the existing art it builds on, and a game screenshot if there
  is one. Pasted images sit in a temporary folder, so ask for them to be copied into the thread.
- Hard requirements of the game: size, cell layout, frame counts, foot positions, file format.
- Whether to stop at the first full render (default) or finish in one pass (only if the user asked
  for one, e.g. "원샷으로").

Leave the rest to pixelwork: thread layout, tools, whether to make a concept image, how to split the
work. Pass on a constraint about these only when the user stated one.

## Iterate

The default is short rounds, as in pixelwork's `WORKFLOW.md`: first full render, show it, wait for
the user, next round. Each round is a new worker, so give it the thread path, the result to continue
from, and the user's feedback in their own words.

## Check

Open the images yourself, enlarged and at game scale; do not rely on the worker's report. Fix small
flaws directly in the thread's source, or send larger ones back. Do not overwrite a result already
in `results/`; write a new numbered folder and update the thread's `README.md`.

## Show

Show the result with the `mdview` skill: motion first, then in the game scene, a before/after
comparison, and the full image, as far as they exist. Say plainly what is still weak and what you
could not check, such as motion seen only as still frames.

Stop there. Putting the art into a game and committing in either repository are separate requests.
