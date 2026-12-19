import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import handoff, { parseHandoffArgs } from "./handoff.ts";

function load(api: object = {}) {
	const commands = new Map<string, any>();
	const events = new Map<string, Function[]>();
	handoff({
		on: (name: string, fn: Function) => events.set(name, [...events.get(name) ?? [], fn]),
		registerTool() {},
		registerCommand: (name: string, command: any) => commands.set(name, command.handler),
		...api,
	} as any);
	return { run: (name: string, args: string, ctx: object) => commands.get(name)(args, ctx), events };
}

async function tempDir(t: any) {
	const dir = await mkdtemp(join(tmpdir(), "pi-handoff-test-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

test("handoff separates the trimmed name, options and opaque task, and rejects malformed input before any work", async () => {
	const cases = [
		["  다음  세션 이름  ", "다음  세션 이름", false, false, ""],
		["이름 --purge", "이름", true, false, ""],
		["이름 --purge --force -- 테스트부터 확인", "이름", true, true, "테스트부터 확인"],
		["이름\t--force\t--purge\t", "이름", true, true, ""],
		["이름 --", "이름", false, false, ""],
		["이름 -- --purge --force --unknown -- 다음\n줄", "이름", false, false, "--purge --force --unknown -- 다음\n줄"],
		["이름--force -- 작업  내부 공백", "이름", false, true, "작업  내부 공백"],
	] as const;
	for (const [input, name, purge, force, task] of cases) {
		assert.deepEqual(parseHandoffArgs(input), { name, purge, force, task }, input);
	}
	const { run } = load();
	for (const input of ["", "  ", "--purge", "-- 작업", "이름 --unknown", "이름 --forceful", "이름 --purge 작업"]) {
		assert.equal(parseHandoffArgs(input), null, input);
		const notices: string[] = [];
		await run("handoff", input, { ui: { notify: (message: string) => notices.push(message) } });
		assert.equal(notices.length, 1);
		assert.match(notices[0]!, /Usage:/);
	}
});

test("manual handoff names an unrelated new session and keeps focus separate from the task", async (t) => {
	const cwd = await tempDir(t);
	const branch: any[] = [{ type: "custom", customType: "agent-mode", data: { mode: "spec" } }];
	const inherited: Record<string, unknown> = {};
	let request = "";
	let editorText = "";
	let options: any;
	const { run } = load({
		sendUserMessage: (text: string) => {
			request = text;
			branch.push(
				{ type: "message", message: { role: "user", content: text } },
				{ type: "message", message: { role: "assistant", content: "Handoff context", stopReason: "stop" } },
			);
		},
	});
	await run("handoff", "  다음  세션  -- 작업\n--purge --force -- 그대로 전달", {
		cwd, model: { provider: "anthropic", id: "test" }, thinkingLevel: "high", hasUI: true,
		ui: { notify() {}, select: async () => "Write focus", editor: async () => "요약 중점" },
		isIdle: () => true,
		waitForIdle: async () => {},
		sessionManager: { getSessionFile: () => join(cwd, "old.jsonl"), getBranch: () => branch, getEntries: () => branch },
		newSession: async (o: any) => {
			options = o;
			await o.setup({
				appendSessionInfo: (name: string) => { inherited.name = name; },
				appendCustomEntry: (key: string, value: unknown) => { inherited[key] = value; },
			});
			await o.withSession({ ui: { notify() {}, setEditorText: (text: string) => { editorText = text; } } });
			return { cancelled: false };
		},
	});
	assert.equal(options.parentSession, undefined);
	assert.deepEqual(inherited, {
		name: "다음  세션",
		"agent-mode": { mode: "spec" },
		"auto-handoff": { enabled: false },
		"handoff-model": { provider: "anthropic", id: "test", thinkingLevel: "high" },
	});
	assert.equal(editorText, "/handover");
	assert.match(request, /^You are writing a handoff note/);
	assert.match(request, /\n\nFocus for this note:\n요약 중점\n\nTask for the next agent:\n작업\n--purge --force -- 그대로 전달$/);
	assert.equal(await readFile(join(cwd, ".pi", "handoff.md"), "utf8"), "Handoff context\n\n---\n\n## Task\n작업\n--purge --force -- 그대로 전달");
});

test("handover rejects bad options, busy and queued sessions before reading or sending", async () => {
	const { run } = load({ sendUserMessage() { assert.fail("must not send"); } });
	for (const args of ["", "--defer"]) {
		for (const [idle, pending] of [[false, false], [true, true]]) {
			const notices: string[] = [];
			await run("handover", args, { isIdle: () => idle, hasPendingMessages: () => pending, ui: { notify: (s: string) => notices.push(s) } });
			assert.match(notices.join(), /Finish or cancel/);
		}
	}
	for (const args of ["--deferr", "--defer --defer", "--defer now"]) {
		const notices: string[] = [];
		await run("handover", args, { ui: { notify: (s: string) => notices.push(s) } });
		assert.deepEqual(notices, ["Usage: /handover [--defer]"]);
	}
});

test("handover preserves the note if its session changes or is disposed during delivery", async (t) => {
	for (const stop of ["switch", "dispose"] as const) {
		const cwd = await tempDir(t);
		const file = join(cwd, ".pi/handoff.md");
		await mkdir(join(cwd, ".pi"));
		await writeFile(file, "Note");
		let sessionId = "original";
		let disposed = false;
		const entries: any[] = [];
		const { run, events } = load({
			sendUserMessage() {
				entries.push({ id: "new", type: "message", message: { role: "user", content: "Note" } });
				if (stop === "switch") sessionId = "replacement";
				else {
					disposed = true;
					for (const fn of events.get("session_shutdown")!) fn();
				}
			},
		});
		await run("handover", "", {
			cwd, isIdle: () => true, hasPendingMessages: () => false,
			ui: { notify() { assert(!disposed, "must not use a disposed UI"); } },
			sessionManager: {
				getSessionId() { assert(!disposed); return sessionId; },
				getSessionFile: () => join(cwd, "session.jsonl"), getBranch: () => entries,
			},
		});
		assert.equal(await readFile(file, "utf8"), "Note");
	}
});

test("fresh names a new session, reports the previous one and purges only a standard session file", async (t) => {
	const dir = await tempDir(t);
	const sessions = join(dir, "sessions");
	await mkdir(sessions);
	for (const [args, file, notices] of [
		["", undefined, ["Usage: /fresh [new session name] [--purge]"]],
		["이름 --purge", join(dir, "outside.jsonl"), ["Cannot determine the current session file path, so --purge cannot be applied. Aborting."]],
		["--purge", undefined, ["Usage: /fresh [new session name] [--purge]"]],
		["포함--purge 이름", join(sessions, "inside.jsonl"), ["포함--purge 이름", "Previous session: 이전"]],
		["새 이름", join(sessions, "keep.jsonl"), ["새 이름", "Previous session: 이전"]],
		["새 이름  --purge ", join(sessions, "old.jsonl"), ["새 이름", "Previous session: 이전 (deleted)"]],
	] as const) {
		if (file) await writeFile(file, "");
		const seen: string[] = [];
		const notify = (s: string) => seen.push(s);
		await load().run("fresh", args, {
			ui: { notify },
			sessionManager: { getSessionName: () => "이전", getSessionFile: () => file },
			newSession: async ({ setup, withSession }: any) => {
				await setup({ appendSessionInfo: (name: string) => seen.push(name) });
				await withSession({ ui: { notify } });
			},
		});
		assert.deepEqual(seen, notices, args);
		if (file) assert.equal(existsSync(file), !args.trim().endsWith("--purge") || !file.includes(sessions), args);
	}
});
