import { access, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import { AUTO_HANDOFF_ENTRY, AUTO_HANDOFF_TASK, nextHandoffName, registerAutoHandoff } from "./auto-handoff.ts";

// Prompt instructions and overall flow are based on default-anton/pi-handoff (Apache-2.0).
// /handoff: the name ends at the first "--"; a standalone "--" makes the rest the task.
// --purge (/handoff, /fresh): deletes the previous session file right after the new session is created (no confirmation, no trash).

const TIMEOUT_MS = 5 * 60 * 1000;
const POLL_MS = 100;
const DELIVERY_CHECK_MS = 1500;
const MODEL_ENTRY = "handoff-model";
const LINEAGE_ENTRY = "auto-handoff-lineage";
const USAGE = "/handoff [next session name] (--purge) (--force) (-- task for the next session)";
const AUTO_FOCUS = "Focus on the current task and the conversation since that task began. Exclude earlier discussions unrelated to the current task. Retain earlier context only when it directly affects the current task's requirements, decisions, constraints, or pending approvals. Do not treat unrelated earlier requests as unfinished work to resume.";
const AUTO_NOTE = "For this automatic handoff, include the user's actual goal, unfinished steps, exact stopping point, completed results, and pending approvals/questions. The generic continuation task below does not describe the original request; preserve its specifics here.";

const INSTRUCTIONS = `You are writing a handoff note for another AI agent with NO access to this chat.

Extract only the context needed to continue the work from this conversation.

Rules:
- Be tight and token-efficient.
- Use only concrete facts from this conversation.
- Prefer specifics: file paths, symbols, commands, errors, outputs, decisions.
- Include constraints/invariants only when explicit, non-negotiable, and relevant.
- Include line numbers only if known from this conversation.
- Omit irrelevant history and broad retrospectives.
- Do not invent missing details.
- If a critical detail is unknown, say so briefly and include the smallest verification step.
- Do not write a plan unless one already exists in this conversation.
- Do not call tools.
- The next agent starts with the same system prompt, project instructions (AGENTS.md and similar), skills list, and tool definitions. Do NOT repeat or summarize any of that: no response-style rules, no commit rules, no mode descriptions, no tool lists.
- Write the note in English, regardless of the language used in this conversation. Keep file paths, identifiers, and quoted error messages verbatim.

Output:
- Markdown only.
- Handoff context only (do not restate the task).`;

export function parseHandoffArgs(args: string) {
	const optionAt = args.indexOf("--");
	const name = (optionAt < 0 ? args : args.slice(0, optionAt)).trim();
	if (!name) return null;

	let rest = optionAt < 0 ? "" : args.slice(optionAt);
	let purge = false;
	let force = false;
	let task = "";
	while (rest) {
		if (/^--(\s|$)/.test(rest)) {
			task = rest.slice(2).trim();
			break; // option-like text inside the task is not parsed again
		}
		const option = /^(--purge|--force)(\s+|$)/.exec(rest);
		if (!option) return null;
		if (option[1] === "--purge") purge = true;
		else force = true;
		rest = rest.slice(option[0].length);
	}
	return { name, purge, force, task };
}

const handoffPath = (cwd: string) => join(cwd, ".pi", "handoff.md");
const exists = (p: string) => access(p).then(() => true, () => false);
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const isUser = (e: SessionEntry) => e.type === "message" && (e.message as any).role === "user";

// Must be read before newSession(), after which ctx no longer points at the old session. Returns null if --purge cannot be applied.
function sessionFileBefore(ctx: ExtensionCommandContext, purge: boolean): string | undefined | null {
	const file = ctx.sessionManager.getSessionFile();
	if (!purge || file?.includes(`${sep}sessions${sep}`)) return file;
	ctx.ui.notify("Cannot determine the current session file path, so --purge cannot be applied. Aborting.", "error");
	return null;
}

async function unlinkOrWarn(ctx: ExtensionContext, file: string, failure: string) {
	try {
		await unlink(file);
	} catch (error) {
		ctx.ui.notify(`${failure}: ${(error as Error).message}`, "warning");
	}
}

function messageText(entry: SessionEntry): string {
	if (entry.type !== "message") return "";
	const content = (entry.message as any).content;
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";
	return content
		.filter((b: any) => b?.type === "text" && typeof b.text === "string")
		.map((b: any) => b.text)
		.join("\n")
		.trim();
}

function findNote(branch: SessionEntry[], from: number, request: string): string | null | undefined {
	let requestAt = -1;
	for (let i = branch.length - 1; i >= from; i--) {
		if (isUser(branch[i]!) && messageText(branch[i]!).startsWith(request.slice(0, 200))) {
			requestAt = i;
			break;
		}
	}
	if (requestAt === -1) return undefined; // request not recorded in the session yet
	// A user message arrived mid-summary; its reply is not the handoff note.
	if (branch.slice(requestAt + 1).some(isUser)) return null;
	for (let i = branch.length - 1; i > requestAt; i--) {
		const e = branch[i]!;
		if (e.type !== "message" || (e.message as any).role !== "assistant") continue;
		if ((e.message as any).stopReason !== "stop") return null;
		return messageText(e) || null;
	}
	return undefined; // no reply yet
}

async function waitForNote(ctx: ExtensionCommandContext, from: number, request: string, active: () => boolean): Promise<string | null> {
	const deadline = Date.now() + TIMEOUT_MS;
	// pi.sendUserMessage returns void, so completion is detected from the stored reply and the idle state.
	while (active() && Date.now() < deadline) {
		if (ctx.isIdle()) {
			const note = findNote(ctx.sessionManager.getBranch(), from, request);
			if (note !== undefined) return note;
		}
		await sleep(POLL_MS);
	}
	if (active()) ctx.abort();
	return null;
}

export default function (pi: ExtensionAPI) {
	pi.registerCommand("fresh", {
		description: "Start a named new session (usage: /fresh [new session name] [--purge])",
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			const purge = /(^|\s)--purge$/.test(trimmed);
			const name = purge ? trimmed.slice(0, -"--purge".length).trim() : trimmed;
			if (!name) {
				ctx.ui.notify("Usage: /fresh [new session name] [--purge]", "info");
				return;
			}
			const previousName = ctx.sessionManager.getSessionName() || "Unnamed";
			const oldFile = sessionFileBefore(ctx, purge);
			if (oldFile === null) return;
			await ctx.newSession({
				setup: async (sessionManager) => {
					sessionManager.appendSessionInfo(name);
				},
				withSession: async (newCtx) => {
					newCtx.ui.notify(`Previous session: ${previousName}${purge ? " (deleted)" : ""}`, "info");
					if (purge && oldFile) await unlinkOrWarn(newCtx, oldFile, "Failed to delete the previous session");
				},
			});
		},
	});

	const auto = registerAutoHandoff(pi, async (ctx) => !!await runHandoff({
		name: nextHandoffName(ctx.sessionManager.getSessionName()),
		purge: false, force: false, task: AUTO_HANDOFF_TASK,
	}, ctx, true));

	pi.on("session_start", async (event, ctx) => {
		if (event.reason !== "new") return;
		const entry = ctx.sessionManager.getBranch().findLast((e) => e.type === "custom" && e.customType === MODEL_ENTRY);
		if (entry?.type !== "custom") return;
		const selection = entry.data as { provider: string; id: string; thinkingLevel: typeof ctx.thinkingLevel };
		const model = ctx.modelRegistry.find(selection.provider, selection.id);
		if (!model || !await pi.setModel(model)) {
			auto.setEnabled(false);
			ctx.ui.notify("Could not restore the previous model. Not resuming automatically.", "error");
			return;
		}
		pi.setThinkingLevel(selection.thinkingLevel ?? pi.getThinkingLevel());
	});

	const runHandoff = async (parsed: NonNullable<ReturnType<typeof parseHandoffArgs>>, ctx: ExtensionCommandContext, automatic = false) => {
		const notify = (message: string, level: "info" | "warning" | "error") => ctx.ui.notify(message, level);
		const { name, purge, force, task } = parsed;
		const stopped = () => auto.disposed || (automatic && !auto.enabled);

		const file = handoffPath(ctx.cwd);
		if (!force && (await exists(file))) {
			notify(`${file} already exists. It may be a handoff not yet consumed by /handover, so aborting. To overwrite, use /handoff [next session name] --force.`, "warning");
			return;
		}
		if (!ctx.model) {
			notify("No model selected.", "error");
			return;
		}
		const oldFile = sessionFileBefore(ctx, purge);
		if (oldFile === null) return;

		await ctx.waitForIdle();
		if (stopped()) return;

		let focus = automatic ? AUTO_FOCUS : "";
		if (!automatic && ctx.hasUI) {
			const WRITE = "Write focus";
			const choice = await ctx.ui.select("Summary focus (used only for writing the note; not passed to the next session)", ["None", WRITE]);
			const text = choice === WRITE ? await ctx.ui.editor("Enter the summary focus:", "") : "";
			if (choice === undefined || text === undefined) {
				notify("Handoff cancelled.", "info");
				return;
			}
			focus = text.trim();
		}

		let request = INSTRUCTIONS;
		if (automatic) request += `\n\n${AUTO_NOTE}`;
		if (focus) request += `\n\nFocus for this note:\n${focus}`;
		if (task) request += `\n\nTask for the next agent:\n${task}`;
		const from = ctx.sessionManager.getBranch().length;

		pi.sendUserMessage(request, ctx.isIdle() ? undefined : { deliverAs: "followUp" });
		notify("Writing handoff note...", "info");
		const note = await waitForNote(ctx, from, request, () => !stopped());
		if (stopped()) return;
		if (!note) {
			notify("Did not receive a handoff note. Keeping the current session.", "error");
			return;
		}

		try {
			await mkdir(dirname(file), { recursive: true });
			await writeFile(file, task ? `${note}\n\n---\n\n## Task\n${task}` : note, { encoding: "utf8", flag: force ? "w" : "wx" });
		} catch (error) {
			notify(`Failed to save handoff.md: ${(error as Error).message}. Keeping the current session.`, "error");
			return;
		}

		if (stopped()) return;
		if (automatic && ctx.hasPendingMessages()) {
			notify("Queued user input exists, so the automatic switch was stopped. The handoff note is kept.", "warning");
			return;
		}
		const modeEntry = ctx.sessionManager.getEntries().findLast((e) => e.type === "custom" && e.customType === "agent-mode" &&
			["plan", "spec", "bash"].includes((e.data as any)?.mode));
		const mode = modeEntry?.type === "custom" ? (modeEntry.data as { mode: string }).mode : "plan";
		const selection = { provider: ctx.model.provider, id: ctx.model.id, thinkingLevel: ctx.thinkingLevel ?? pi.getThinkingLevel() };
		const enabled = auto.enabled;
		const draft = automatic ? ctx.ui.getEditorText() : "";
		const lineage = automatic ? ctx.sessionManager.getBranch().findLast((e) =>
			e.type === "custom" && e.customType === LINEAGE_ENTRY) : undefined;
		const root = lineage?.type === "custom" ? (lineage.data as { rootSession?: string } | undefined)?.rootSession : undefined;
		// Automatic: sibling under the same root session, previous session recorded separately. Manual: standalone session with no parent.
		const parentSession = !automatic ? undefined : typeof root === "string" && root ? root : oldFile;
		const result = await ctx.newSession({
			parentSession,
			setup: async (sessionManager) => {
				sessionManager.appendSessionInfo(name);
				sessionManager.appendCustomEntry("agent-mode", { mode });
				sessionManager.appendCustomEntry(AUTO_HANDOFF_ENTRY, { enabled });
				sessionManager.appendCustomEntry(MODEL_ENTRY, selection);
				// Stored as a user message first so the note survives a failed resume or exit.
				if (automatic) {
					sessionManager.appendCustomEntry(LINEAGE_ENTRY, { rootSession: parentSession, previousSession: oldFile });
					sessionManager.appendMessage({ role: "user", content: note, timestamp: Date.now() });
				}
			},
			withSession: async (newCtx) => {
				if (!automatic) {
					newCtx.ui.setEditorText("/handover");
					if (purge && oldFile) await unlinkOrWarn(newCtx, oldFile, "Failed to delete the previous session");
					newCtx.ui.notify(`Handoff saved to ${file}. Press Enter to run /handover.`, "info");
					return;
				}
				newCtx.ui.setEditorText(draft);
				if (newCtx.model?.provider !== selection.provider || newCtx.model?.id !== selection.id ||
					!(globalThis as any).__piAutoHandoff?.enabled) {
					newCtx.ui.notify("Could not restore the inherited state, so automatic resume was stopped. The note is kept.", "error");
					return;
				}
				await unlinkOrWarn(newCtx, file, "Failed to clean up the handoff note");
				newCtx.ui.notify(`Continuing in session ${name}.`, "info");
				await newCtx.sendUserMessage(task);
			},
		});

		if (result.cancelled) {
			notify(`New session creation was cancelled. Keeping the current session; the note remains at ${file}.`, "info");
			return;
		}
		return true;
	};

	pi.registerCommand("handoff", {
		description: `Save a handoff note to .pi/handoff.md and move to a named new session (usage: ${USAGE})`,
		handler: async (args, ctx) => {
			const parsed = parseHandoffArgs(args);
			if (!parsed) {
				ctx.ui.notify(`Missing name or invalid options. Usage: ${USAGE}`, "warning");
				return;
			}
			if (auto.busy) {
				ctx.ui.notify("A handoff is already in progress.", "warning");
				return;
			}
			auto.busy = true;
			try {
				await runHandoff(parsed, ctx);
			} catch (error) {
				if (auto.disposed) throw error;
				ctx.ui.notify(`Handoff failed: ${(error as Error).message}`, "error");
			} finally {
				auto.busy = false;
			}
		},
	});

	pi.registerCommand("handover", {
		description: "Load .pi/handoff.md; --defer saves without calling the model (usage: /handover [--defer])",
		getArgumentCompletions: (prefix) => "--defer".startsWith(prefix) ? [{ value: "--defer", label: "--defer" }] : [],
		handler: async (args, ctx) => {
			const option = args.trim();
			if (option && option !== "--defer") {
				ctx.ui.notify("Usage: /handover [--defer]", "warning");
				return;
			}
			if (auto.busy || !ctx.isIdle() || ctx.hasPendingMessages()) {
				ctx.ui.notify("Finish or cancel the running task and queued input, then run /handover.", "warning");
				return;
			}
			auto.busy = true;
			const file = handoffPath(ctx.cwd);
			const changed = () => ctx.ui.notify("The handoff file changed, so it was not deleted.", "warning");
			try {
				const raw = await readFile(file, "utf8");
				const text = raw.trim();
				if (!text) {
					ctx.ui.notify(`${file} is empty.`, "warning");
					return;
				}
				const sessionFile = ctx.sessionManager.getSessionFile();
				const sessionId = ctx.sessionManager.getSessionId();
				if (option === "--defer") {
					if (!sessionFile) {
						ctx.ui.notify("Cannot store the note in a non-persistent session. The file is kept.", "warning");
						return;
					}
					if (!ctx.isIdle() || ctx.hasPendingMessages()) {
						ctx.ui.notify("A task or queued input is in progress, so the note is kept.", "warning");
						return;
					}
					// shortcut: custom messages cannot persist a fresh session; use the live manager until Pi exposes a no-turn user-message API.
					const manager = ctx.sessionManager as SessionManager;
					const requestId = manager.appendMessage({ role: "user", content: "/handover --defer", timestamp: Date.now() });
					// The supported no-turn API updates both live model context and UI, without replacing the session.
					pi.sendMessage({ customType: "handover-note", content: text, display: true, details: { requestId } }, { triggerTurn: false });
					const saved = (await readFile(sessionFile, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as SessionEntry);
					if (!saved.some((entry) => entry.type === "custom_message" && entry.customType === "handover-note" &&
						(entry.details as { requestId?: string } | undefined)?.requestId === requestId && entry.content === text)) {
						throw new Error("Could not confirm the note was saved to disk. The original file is kept.");
					}
					const current = await readFile(file, "utf8");
					if (auto.disposed || ctx.sessionManager.getSessionId() !== sessionId) return;
					if (current === raw) await unlink(file);
					else changed();
					if (!auto.disposed) ctx.ui.notify("Note saved to the session. The model was not called. After quitting, reopen it with pi --resume.", "info");
					return;
				}
				const previous = new Set(ctx.sessionManager.getBranch().map((entry) => entry.id));
				pi.sendUserMessage(text);
				// sendUserMessage is fire-and-forget; only a new persisted user entry proves delivery.
				const deadline = Date.now() + DELIVERY_CHECK_MS;
				while (!auto.disposed && Date.now() < deadline) {
					if (ctx.sessionManager.getSessionId() !== sessionId || ctx.sessionManager.getSessionFile() !== sessionFile) return;
					if (!sessionFile) break;
					if (ctx.sessionManager.getBranch().some((entry) => !previous.has(entry.id) && isUser(entry) && messageText(entry) === text)) {
						// Do not remove a note replaced while delivery was pending.
						if (await readFile(file, "utf8") === raw) await unlink(file);
						else changed();
						return;
					}
					await sleep(POLL_MS);
				}
				if (!auto.disposed) ctx.ui.notify("Could not confirm the note was persisted, so the file is kept. Check whether it was delivered, then retry.", "warning");
			} catch (error) {
				if (!auto.disposed) ctx.ui.notify(`Failed to deliver the handoff or clean up the file: ${(error as Error).message}`, "warning");
			} finally {
				auto.busy = false;
			}
		},
	});
}
