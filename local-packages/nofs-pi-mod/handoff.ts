import { access, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import { AUTO_HANDOFF_ENTRY, AUTO_HANDOFF_TASK, nextHandoffName, registerAutoHandoff } from "./auto-handoff.ts";

// /handoff [이름] (--purge) (--force) (-- 작업): 현재 세션(따뜻한 캐시)에 핸드오프 노트를 쓰게 하고,
//   <cwd>/.pi/handoff.md 에 저장한 뒤 지정한 이름으로 새 세션을 시작한다. 입력창에는 /handover 가 채워져 있다.
//   이름은 첫 -- 앞까지의 문자열을 trim 한 값이며 필수다. 단독 -- 뒤는 전부 작업으로 취급한다.
//   UI 가 있으면 노트 작성 전에 요약 중점을 묻는다 (작성 안 함 / 직접 작성). Esc 는 핸드오프 전체를 취소한다.
//   요약 중점은 노트를 쓰는 현재 세션에만 전달되고 handoff.md 에는 저장하지 않는다.
//   작업은 노트 작성 요청과 handoff.md 의 ## Task 양쪽에 들어간다.
//   handoff.md 가 이미 있으면 경고만 하고 중단한다. --force 가 있으면 확인 없이 덮어쓴다.
//   --purge 가 있으면 새 세션이 만들어진 뒤 현재 세션 파일을 바로 삭제한다 (확인 없음, 휴지통 없음).
// /handover [--defer]: handoff.md 를 읽어 메시지로 전송하고 파일을 삭제한다.
//   idle 상태에서만 보내며, 원문이 영속 세션에 저장된 것을 확인한 뒤 삭제한다.
//   --defer 는 실행한 명령을 사용자 메시지로 기록하고, 노트를 무응답 custom 메시지로 저장한다.
// /fresh [--purge] [이름]: 빈 새 세션을 만들고 직전 이름은 모델에 전달하지 않는 UI 알림으로 표시한다.
//   --purge 는 /handoff 와 같다.
// 프롬프트 지시문과 전체 흐름은 default-anton/pi-handoff (Apache-2.0) 를 참고했다.

const TIMEOUT_MS = 5 * 60 * 1000;
const POLL_MS = 100;
const DELIVERY_CHECK_MS = 1500;
const MODEL_ENTRY = "handoff-model";
const LINEAGE_ENTRY = "auto-handoff-lineage";
const USAGE = "/handoff [다음 세션 이름] (--purge) (--force) (-- 다음 세션에서 할 일)";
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
			break; // 작업 안의 옵션처럼 보이는 문자열은 다시 해석하지 않는다.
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

// newSession 이후에는 ctx 가 이전 세션을 가리키지 않으므로 미리 저장한다. --purge 를 적용할 수 없으면 null.
function sessionFileBefore(ctx: ExtensionCommandContext, purge: boolean): string | undefined | null {
	const file = ctx.sessionManager.getSessionFile();
	if (!purge || file?.includes(`${sep}sessions${sep}`)) return file;
	ctx.ui.notify("현재 세션 파일 경로를 확인할 수 없어 --purge 를 적용할 수 없습니다. 중단합니다.", "error");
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

// 요청 user 메시지 이후에 끝까지 응답한 assistant 메시지의 텍스트를 찾는다.
function findNote(branch: SessionEntry[], from: number, request: string): string | null | undefined {
	let requestAt = -1;
	for (let i = branch.length - 1; i >= from; i--) {
		if (isUser(branch[i]!) && messageText(branch[i]!).startsWith(request.slice(0, 200))) {
			requestAt = i;
			break;
		}
	}
	if (requestAt === -1) return undefined; // 아직 요청이 세션에 기록되지 않음
	// 요약 도중 들어온 사용자 요청의 답변을 핸드오프 노트로 오인하지 않는다.
	if (branch.slice(requestAt + 1).some(isUser)) return null;
	for (let i = branch.length - 1; i > requestAt; i--) {
		const e = branch[i]!;
		if (e.type !== "message" || (e.message as any).role !== "assistant") continue;
		if ((e.message as any).stopReason !== "stop") return null;
		return messageText(e) || null;
	}
	return undefined; // 아직 응답 없음
}

async function waitForNote(ctx: ExtensionCommandContext, from: number, request: string, active: () => boolean): Promise<string | null> {
	const deadline = Date.now() + TIMEOUT_MS;
	// pi.sendUserMessage 는 void 이므로 저장된 응답과 idle 상태로 완료를 확인한다.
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
		description: "Start a named new session (usage: /fresh [--purge] [new session name])",
		handler: async (args, ctx) => {
			const purge = /^--purge(\s|$)/.test(args.trim());
			const name = purge ? args.trim().slice("--purge".length).trim() : args.trim();
			if (!name) {
				ctx.ui.notify("사용법: /fresh [--purge] [새 세션 이름]", "info");
				return;
			}
			const previousName = ctx.sessionManager.getSessionName() || "이름 없음";
			const oldFile = sessionFileBefore(ctx, purge);
			if (oldFile === null) return;
			await ctx.newSession({
				setup: async (sessionManager) => {
					sessionManager.appendSessionInfo(name);
				},
				withSession: async (newCtx) => {
					newCtx.ui.notify(`직전 세션: ${previousName}${purge ? " (삭제됨)" : ""}`, "info");
					if (purge && oldFile) await unlinkOrWarn(newCtx, oldFile, "이전 세션 삭제에 실패했습니다");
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
			ctx.ui.notify("이전 모델을 복원하지 못했습니다. 자동 재개하지 않습니다.", "error");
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
			notify(`${file} 이(가) 이미 있습니다. 아직 /handover 로 소비되지 않은 핸드오프일 수 있어 중단합니다. 덮어쓰려면 /handoff [다음 세션 이름] --force 를 사용하십시오.`, "warning");
			return;
		}
		if (!ctx.model) {
			notify("모델이 선택되어 있지 않습니다.", "error");
			return;
		}
		const oldFile = sessionFileBefore(ctx, purge);
		if (oldFile === null) return;

		await ctx.waitForIdle();
		if (stopped()) return;

		// 수동 실행에서만 요약 중점을 묻는다.
		let focus = automatic ? AUTO_FOCUS : "";
		if (!automatic && ctx.hasUI) {
			const WRITE = "직접 작성";
			const choice = await ctx.ui.select("요약 중점 (노트 작성에만 쓰이고 다음 세션에는 전달되지 않습니다)", ["작성 안 함", WRITE]);
			const text = choice === WRITE ? await ctx.ui.editor("요약 중점을 입력하십시오:", "") : "";
			if (choice === undefined || text === undefined) {
				notify("핸드오프를 취소했습니다.", "info");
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
		notify("핸드오프 노트를 만드는 중...", "info");
		const note = await waitForNote(ctx, from, request, () => !stopped());
		if (stopped()) return;
		if (!note) {
			notify("핸드오프 노트를 받지 못했습니다. 현재 세션은 그대로 둡니다.", "error");
			return;
		}

		try {
			await mkdir(dirname(file), { recursive: true });
			await writeFile(file, task ? `${note}\n\n---\n\n## Task\n${task}` : note, { encoding: "utf8", flag: force ? "w" : "wx" });
		} catch (error) {
			notify(`handoff.md 저장에 실패했습니다: ${(error as Error).message}. 현재 세션은 그대로 둡니다.`, "error");
			return;
		}

		if (stopped()) return;
		if (automatic && ctx.hasPendingMessages()) {
			notify("대기 중인 사용자 입력이 있어 자동 전환을 중단했습니다. 핸드오프 노트는 보존합니다.", "warning");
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
		// 자동 전환은 같은 기준 세션 아래에 형제로 만들고, 직전 세션은 별도로 기록한다.
		// 수동 전환은 부모 없이 완전히 별개의 세션으로 만든다.
		const parentSession = !automatic ? undefined : typeof root === "string" && root ? root : oldFile;
		const result = await ctx.newSession({
			parentSession,
			setup: async (sessionManager) => {
				sessionManager.appendSessionInfo(name);
				sessionManager.appendCustomEntry("agent-mode", { mode });
				sessionManager.appendCustomEntry(AUTO_HANDOFF_ENTRY, { enabled });
				sessionManager.appendCustomEntry(MODEL_ENTRY, selection);
				// 사용자 메시지로 먼저 저장하여 재개 실패/종료 시에도 노트를 잃지 않는다.
				if (automatic) {
					sessionManager.appendCustomEntry(LINEAGE_ENTRY, { rootSession: parentSession, previousSession: oldFile });
					sessionManager.appendMessage({ role: "user", content: note, timestamp: Date.now() });
				}
			},
			withSession: async (newCtx) => {
				if (!automatic) {
					newCtx.ui.setEditorText("/handover");
					if (purge && oldFile) await unlinkOrWarn(newCtx, oldFile, "이전 세션 삭제에 실패했습니다");
					newCtx.ui.notify(`핸드오프를 ${file} 에 저장했습니다. Enter 로 /handover 를 실행하십시오.`, "info");
					return;
				}
				newCtx.ui.setEditorText(draft);
				if (newCtx.model?.provider !== selection.provider || newCtx.model?.id !== selection.id ||
					!(globalThis as any).__piAutoHandoff?.enabled) {
					newCtx.ui.notify("계승 상태를 복원하지 못해 자동 재개를 중단했습니다. 노트는 보존합니다.", "error");
					return;
				}
				await unlinkOrWarn(newCtx, file, "핸드오프 노트 정리에 실패했습니다");
				newCtx.ui.notify(`${name} 세션에서 이어서 진행합니다.`, "info");
				await newCtx.sendUserMessage(task);
			},
		});

		if (result.cancelled) {
			notify(`새 세션 생성이 취소되어 현재 세션을 그대로 둡니다. 노트는 ${file} 에 남아 있습니다.`, "info");
			return;
		}
		return true;
	};

	pi.registerCommand("handoff", {
		description: `Save a handoff note to .pi/handoff.md and move to a named new session (usage: ${USAGE})`,
		handler: async (args, ctx) => {
			const parsed = parseHandoffArgs(args);
			if (!parsed) {
				ctx.ui.notify(`이름이 없거나 옵션 형식이 잘못되었습니다. 사용법: ${USAGE}`, "warning");
				return;
			}
			if (auto.busy) {
				ctx.ui.notify("이미 핸드오프를 진행 중입니다.", "warning");
				return;
			}
			auto.busy = true;
			try {
				await runHandoff(parsed, ctx);
			} catch (error) {
				if (auto.disposed) throw error;
				ctx.ui.notify(`핸드오프 실패: ${(error as Error).message}`, "error");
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
				ctx.ui.notify("사용법: /handover [--defer]", "warning");
				return;
			}
			if (auto.busy || !ctx.isIdle() || ctx.hasPendingMessages()) {
				ctx.ui.notify("진행 중인 작업이나 대기 입력을 마친 뒤 /handover 를 실행하십시오.", "warning");
				return;
			}
			auto.busy = true;
			const file = handoffPath(ctx.cwd);
			const changed = () => ctx.ui.notify("핸드오프 파일이 변경되어 삭제하지 않았습니다.", "warning");
			try {
				const raw = await readFile(file, "utf8");
				const text = raw.trim();
				if (!text) {
					ctx.ui.notify(`${file} 이(가) 비어 있습니다.`, "warning");
					return;
				}
				const sessionFile = ctx.sessionManager.getSessionFile();
				const sessionId = ctx.sessionManager.getSessionId();
				if (option === "--defer") {
					if (!sessionFile) {
						ctx.ui.notify("비영속 세션에는 노트를 보관할 수 없습니다. 파일을 보존했습니다.", "warning");
						return;
					}
					if (!ctx.isIdle() || ctx.hasPendingMessages()) {
						ctx.ui.notify("진행 중인 작업이나 대기 입력이 있어 노트를 보존했습니다.", "warning");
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
						throw new Error("노트의 디스크 저장을 확인하지 못했습니다. 원본 파일을 보존합니다.");
					}
					const current = await readFile(file, "utf8");
					if (auto.disposed || ctx.sessionManager.getSessionId() !== sessionId) return;
					if (current === raw) await unlink(file);
					else changed();
					if (!auto.disposed) ctx.ui.notify("노트를 세션에 저장했습니다. 모델은 호출하지 않았습니다. 종료 후 pi --resume 으로 다시 열 수 있습니다.", "info");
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
				if (!auto.disposed) ctx.ui.notify("노트의 영속 저장을 확인하지 못해 파일을 보존했습니다. 전달 여부를 확인한 뒤 재시도하십시오.", "warning");
			} catch (error) {
				if (!auto.disposed) ctx.ui.notify(`핸드오프 전달 또는 파일 정리에 실패했습니다: ${(error as Error).message}`, "warning");
			} finally {
				auto.busy = false;
			}
		},
	});
}
