import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { stripTypeScriptTypes, syncBuiltinESMExports } from "node:module";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import vm from "node:vm";
import { BLUE, gauge, GREEN, RED, YELLOW } from "./colors.ts";
import { gitLabel, parseGitStatus, watchGitStatus } from "./footer-git.ts";

const porcelain = (extra = "", ahead = 0, behind = 0) =>
	`# branch.oid abc\0# branch.head main\0# branch.upstream origin/main\0# branch.ab +${ahead} -${behind}\0${extra}`;
const settle = () => new Promise<void>((done) => setImmediate(done));

test("porcelain parsing and exact label spacing", () => {
	assert.deepEqual(parseGitStatus(porcelain()), { branch: "main", dirty: false, ahead: 0, behind: 0 });
	const label = (extra: string, ahead = 0, behind = 0) => gitLabel(parseGitStatus(porcelain(extra, ahead, behind)));
	for (const record of ["1 .M file", "u UU file", "? new file"]) assert.equal(label(record + "\0"), "main *");
	assert.deepEqual([label("", 2), label("", 0, 1), label("1 .M file\0", 2, 1)], ["main↑ 2", "main↓ 1", "main *↑ 2 ↓ 1"]);
	assert.equal(parseGitStatus("# branch.head (detached)\0").branch, "detached");
	// A rename's old filename can look like a status header, and filenames can contain newlines.
	assert.equal(label("2 R. new\nname\0# branch.ab +99 -99\0", 2), "main *↑ 2");
});

test("watcher batches changes, skips ignored files, limits queries and cleans up", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 100_000 });
	const root = resolve("test-repo");
	const watchers: Array<{ event: (kind: string, name: string) => void; closed?: boolean }> = [];
	const calls: string[][] = [], states: unknown[] = [];
	let statusOutput = porcelain(), failStatus = false;
	t.mock.method(fs, "watch", (_directory: string, _options: unknown, event: any) => {
		const record: (typeof watchers)[number] = { event };
		watchers.push(record);
		return Object.assign(new EventEmitter(), { unref() {}, close() { record.closed = true; } });
	});
	t.mock.method(childProcess, "execFile", (_file: string, args: string[], _options: unknown, callback: Function) => {
		calls.push(args);
		let input = "";
		queueMicrotask(() => {
			if (args.includes("rev-parse")) callback(null, [root, join(root, ".git"), join(root, ".git")].join("\n") + "\n");
			else if (args.includes("check-ignore")) callback(null, input.split("\0").filter((p) => p.startsWith("sessions/")).join("\0") + "\0");
			else callback(failStatus ? new Error("status failed") : null, statusOutput);
		});
		return { stdin: { on() {}, end(value = "") { input = value; } } };
	});
	syncBuiltinESMExports();
	t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
	const monitor = watchGitStatus(root, (value) => states.push(value), () => assert.fail("watch failed"));
	t.after(() => monitor.dispose());
	const statuses = () => calls.filter((args) => args.includes("status")).length;
	const change = (path: string) => watchers[0]!.event("change", path);
	const advance = async (ms: number) => { t.mock.timers.tick(ms); await settle(); };
	await settle();
	assert.equal(statuses(), 1);
	assert.equal(watchers.length, 1, "the git dir inside the work tree needs no extra watcher");
	await advance(60_000);
	assert.equal(statuses(), 1, "no polling when idle");

	statusOutput = porcelain("1 .M file\0", 2);
	change("file");
	change("another-file");
	await advance(999);
	assert.equal(statuses(), 1);
	await advance(1);
	assert.equal(statuses(), 2, "one status for the burst after a 1 s debounce");
	assert.equal(gitLabel(states.at(-1) as any), "main *↑ 2");
	change("file");
	await advance(4999);
	assert.equal(statuses(), 2, "a 5 s cooldown follows each query");
	await advance(1);
	assert.equal(statuses(), 3);
	// A continuous stream of events still refreshes within 5 s of the first one.
	for (let i = 0; i < 10; i++) {
		change("file");
		await advance(500);
	}
	assert.equal(statuses(), 4);

	change("sessions/current.jsonl");
	await advance(5000);
	assert.equal(statuses(), 4, "ignored logs do not run status");
	const beforeIgnored = calls.length;
	change("sessions/current.jsonl");
	change(".git/objects/ab/cd");
	change(".git/index.lock");
	await advance(60_000);
	assert.equal(calls.length, beforeIgnored, "cached ignored events do not even spawn Git");

	statusOutput = porcelain("", 0, 1);
	change(".git/refs/remotes/origin/main");
	await advance(1000);
	assert.equal((states.at(-1) as any).behind, 1, "ref changes force a status query");
	failStatus = true;
	monitor.refresh();
	await advance(5000);
	assert.equal(states.at(-1), undefined, "a failure clears stale status");
	monitor.refresh();
	monitor.dispose();
	const beforeDispose = calls.length;
	await advance(60_000);
	assert.equal(calls.length, beforeDispose);
	assert(watchers.every((watcher) => watcher.closed));
});

test("real Git and filesystem watcher detect an external file creation", { timeout: 12_000 }, async () => {
	const directory = fs.mkdtempSync(join(tmpdir(), "pi-footer-git-"));
	const dirty: boolean[] = [];
	let monitor: ReturnType<typeof watchGitStatus> | undefined;
	try {
		childProcess.execFileSync("git", ["init", "--initial-branch=main", directory], { stdio: "ignore", windowsHide: true });
		await new Promise<void>((done, fail) => {
			monitor = watchGitStatus(directory, (status) => {
				dirty.push(status!.dirty);
				if (dirty.length === 1) fs.writeFileSync(join(directory, "external.txt"), "created outside Pi");
				else done();
			}, () => fail(new Error("Filesystem watch failed")));
		});
	} finally {
		monitor?.dispose();
		fs.rmSync(directory, { recursive: true, force: true });
	}
	assert.deepEqual(dirty, [false, true]);
});

test("footer layout, Git colors, black context gauge and cache ratios", () => {
	// Run the extension against a small UI host, without loading pi or touching the user's session.
	const source = stripTypeScriptTypes(fs.readFileSync(new URL("./footer.ts", import.meta.url), "utf8"))
		.replace(/^import[^;]+;\r?$/gm, "")
		.replace(/export default function\s*\(pi\s*\)/, "function install(pi)");
	const colored: Array<{ color: number[]; text: string }> = [];
	let gitChanged: (status: unknown) => void;
	const sandbox: any = {
		BLUE, GREEN, RED, YELLOW, gauge, gitLabel, basename: () => "repo",
		fg(color: number[], text: string) { colored.push({ color, text }); return text; },
		visibleWidth: (text: string) => text.length,
		truncateToWidth: (text: string, width: number) => text.slice(0, width),
		watchGitStatus(_cwd: string, changed: typeof gitChanged) { gitChanged = changed; return { refresh() {}, dispose() {} }; },
	};
	vm.runInNewContext(source, sandbox);
	const handlers = new Map<string, Function>();
	let component: { render(width: number): string[]; dispose(): void };
	let context: { tokens: number | null; contextWindow: number; percent?: number | null } | undefined = { tokens: 32100, contextWindow: 200000 };
	let session: string | undefined = "test-session";
	const assistant = (input: number, cacheRead: number) => ({ type: "message", message: { role: "assistant", usage: { input, output: 999, cacheRead, cacheWrite: 0 } } });
	const ctx = {
		hasUI: true, cwd: "repo", model: { id: "must-not-appear", contextWindow: 200000 },
		getContextUsage: () => context,
		sessionManager: { getLeafId: () => "leaf", getBranch: () => [assistant(100, 0), ...Array.from({ length: 5 }, () => assistant(10, 90))] },
		ui: { setFooter(factory: Function) {
			component = factory({ requestRender() {} }, { fg: (_color: string, text: string) => text }, { getGitBranch: () => "main", onBranchChange: () => () => {} });
		}, notify() {} },
	};
	sandbox.install({ on: (name: string, fn: Function) => handlers.set(name, fn), getSessionName: () => session });
	handlers.get("session_start")!({}, ctx);
	const line = (width = 200) => component.render(width)[0]!;
	for (const [dirty, behind, color, label] of [[false, 0, BLUE, "main↑ 2"], [true, 0, YELLOW, "main *↑ 2"], [true, 1, RED, "main *↑ 2 ↓ 1"]] as const) {
		gitChanged!({ branch: "main", dirty, ahead: 2, behind });
		colored.length = 0;
		assert.equal(line(120).replace(/ +/g, " "), `⌂ repo - test-session ⎇ ${label} ⣀⡀ 32.1k/200.0k - ✅75.0% - 90.0%`);
		assert.deepEqual(Object.fromEntries(colored.map((entry) => [entry.text, String(entry.color)])),
			{ [`⎇ ${label}`]: String(color), "⣀⡀": "0,0,0", "✅75.0%": String(RED), "90.0%": String(GREEN) });
	}
	context = { tokens: null, contextWindow: 200000, percent: null };
	assert(line().includes(`${gauge(0, 200)} --/200.0k`));
	context = { tokens: 100000, contextWindow: 200000, percent: 75 };
	assert(line().includes(`${gauge(75, 200)} 100.0k/200.0k`), "the reported percent wins over tokens / window");
	context = undefined;
	assert(line().includes(`${gauge(0, 200)} --/200.0k`));
	gitChanged!(null);
	assert(line().includes("∅ no git"));
	gitChanged!(undefined);
	assert(line().includes("⎇ main ?"));
	session = undefined;
	assert(line().includes("!! 익명의 세션 !!"));
	session = "s";
	// Narrow fallbacks: left (10) + middle (8) + right (29) need 2 more spaces, then the middle goes, then the left is trimmed.
	const right = `${gauge(0, 49)} --/200.0k - ✅75.0% - 90.0%`;
	assert.equal(line(49), `⌂ repo - s ⎇ main ? ${right}`);
	assert.equal(line(48), `⌂ repo - s${" ".repeat(9)}${right}`);
	assert.equal(line(39), `⌂ repo -  ${right}`);
	assert.equal(line(33), right);
	for (let width = 1; width <= 120; width++) assert(line(width).length <= width);
	(globalThis as any).__piPua = true;
	try {
		assert.match(line(55), /⡀\u2800/);
		assert.match(line(56), /\uF100 --/);
		context = { tokens: 20000, contextWindow: 200000, percent: 10 };
		assert.match(line(56), /\uF106 20\.0k\/200\.0k/);
	} finally {
		delete (globalThis as any).__piPua;
	}
	component.dispose();
});
