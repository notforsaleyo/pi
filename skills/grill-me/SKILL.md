---
name: grill-me
description: Interview the user relentlessly about a plan, design, piece of writing, or decision until every branch of the decision tree is resolved. Works for code and non-code work alike.
disable-model-invocation: true
---

# Grill me

Adapted from `grilling` in mattpocock/skills (MIT).

Interview the user relentlessly about the given topic until you reach a shared understanding. If no topic was given, first ask what to grill.

## Decision tree

Map the topic as a design tree: every decision branches into the decisions that hang off it. The frontier is every open decision whose prerequisites are already settled: the questions you can ask now without guessing at answers you have not heard yet.

## Rounds

- Ask each round with one `ask_user_question` call, then wait for the answers. Rounds depend on earlier answers, so a separate call per round is expected; the rule against stacking calls does not apply between rounds.
- A round holds up to 4 frontier questions. If the frontier is larger, ask first the ones that unblock the most other decisions.
- A question whose answer depends on another question still open in this round belongs to a later round.
- Put your recommended answer first, labeled "(Recommended)". For open-ended questions, offer your best candidate answers as options; the user can always type their own.
- Put background the user needs for deciding in the message text before the call. Use `preview` only to compare concrete artifacts (outlines, code, mockups).
- After each round, update the tree: settled decisions unblock dependent questions, and answers can open new branches. Recompute the frontier and ask the next round.

## Facts vs decisions

Finding facts is your job, never the user's. Look them up yourself (files, docs, the web) instead of asking. Use `subagent` only for a broad investigation that would flood this context. Stay within the current mode's limits. Decisions belong to the user: put each one to them and wait.

## Finishing

- The session is done when the frontier is empty: every branch visited, every fact looked up, nothing silently assumed.
- Then summarize the settled decisions and any remaining assumptions, and ask the user to confirm the shared understanding. Do not act before they confirm, and then act only as the current mode allows.
- If the user abandons a questionnaire or asks to stop, stop and summarize what is settled and what is still open.
