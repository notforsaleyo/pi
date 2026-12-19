import assert from "node:assert/strict";
import { test } from "node:test";
import { handoffThreshold, nextHandoffName, parseThresholds, registerAutoHandoff } from "./auto-handoff.ts";

// Fake pi host around the real auto-handoff.json (openai-codex: 60%).
function host(handoffResult = true) {
	const events = new Map<string, Function>();
	const commands = new Map<string, any>();
	const tools = new Map<string, any>();
	const entries: any[] = [];
	const queued: string[] = [];
	const notices: string[] = [];
	const counts = { aborts: 0, handoffs: 0, renders: 0 };
	(globalThis as any).__piInputBox = { requestRender: () => counts.renders++ };
	const ctx: any = {
		model: { provider: "openai-codex", id: "test" },
		percent: 60 as number | null,
		pendingMessages: false,
		sessionManager: { getBranch: () => entries },
		ui: { notify: (text: string) => notices.push(text) },
		getContextUsage: () => ({ percent: ctx.percent }),
		hasPendingMessages: () => ctx.pendingMessages,
		isIdle: () => true,
		abort: () => counts.aborts++,
	};
	const state = registerAutoHandoff({
		on: (name: string, fn: Function) => events.set(name, fn),
		registerCommand: (name: string, command: any) => commands.set(name, command),
		registerTool: (tool: any) => tools.set(tool.name, tool),
		appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data }),
		sendUserMessage: async (text: string, options: any) => {
			assert.equal(options.expandPromptTemplates, true);
			queued.push(text);
		},
	} as any, async () => { counts.handoffs++; return handoffResult; });
	const emit = (name: string, event: any = {}) => events.get(name)!(event, ctx);
	const turn = (event = {}) => {
		const result = emit("turn_end", { outcome: "completed", toolResults: [{}], entries: [], continue: false, ...event });
		if (result?.entries) entries.push(...result.entries);
		return result;
	};
	emit("session_start", { reason: "startup" });
	return { state, ctx, entries, queued, notices, counts, emit, turn,
		command: (args: string) => commands.get("auto-handoff").handler(args, ctx),
		request: () => tools.get("request_handoff").execute("request", {}, ctx.signal, undefined, ctx),
		get nudges() { return entries.filter((e) => e.type === "custom_message" && e.customType === "auto-handoff-nudge"); },
	};
}

test("thresholds prefer the exact model, fail closed on invalid values; names increase one suffix", () => {
	const config = parseThresholds({ providers: { openai: 60, anthropic: 25 }, models: { "anthropic/small": 50 } });
	assert.equal(handoffThreshold(config, "anthropic", "test"), 25);
	assert.equal(handoffThreshold(config, "anthropic", "small"), 50);
	assert.equal(handoffThreshold(config, "unknown", "test"), undefined);
	assert.equal(handoffThreshold(config, "toString", "test"), undefined);
	assert.equal(handoffThreshold(parseThresholds(JSON.parse('{"providers":{"__proto__":30}}')), "__proto__", "x"), 30);
	for (const invalid of [null, [], "60", -1, 0, 100, Infinity, NaN]) assert.throws(() => parseThresholds({ providers: { test: invalid } }));
	for (const invalid of [null, 1, { providers: [] }, { models: "bad" }]) assert.throws(() => parseThresholds(invalid));

	assert.equal(nextHandoffName("작업명"), "작업명_1");
	assert.equal(nextHandoffName(" 작업_9 "), "작업_10");
	assert.equal(nextHandoffName(undefined), "Unnamed_1");
	assert.equal(nextHandoffName("a_9007199254740992"), "a_9007199254740993");
});

test("default off; explicit switches persist, repaint and survive reload; a separate new session is off", async () => {
	const h = host();
	h.turn();
	h.emit("agent_settled", { aborted: false });
	assert.deepEqual([h.state.enabled, h.nudges.length, h.counts.aborts, h.queued.length], [false, 0, 0, 0]);
	await h.command("on");
	assert.equal((globalThis as any).__piAutoHandoff.enabled, true);
	assert.equal(h.counts.renders, 2);
	h.emit("session_start", { reason: "reload" });
	assert.equal(h.state.enabled, true);
	await h.command("off");
	assert.equal((globalThis as any).__piAutoHandoff.enabled, false);
	await h.command("invalid");
	assert.match(h.notices.at(-1)!, /Usage/);
	h.entries.length = 0;
	h.emit("session_start", { reason: "new" });
	assert.equal(h.state.enabled, false);
	h.emit("session_shutdown");
	assert.equal((globalThis as any).__piAutoHandoff, undefined);
});

test("threshold compaction is blocked only between the model's request and the switch", async () => {
	const h = host();
	await h.command("on");
	assert.equal(h.turn({ toolResults: [] }).continue, true, "a final answer is nudged too");
	assert.equal(h.emit("session_before_compact", { reason: "threshold" }), undefined, "wrap-up keeps normal compaction");
	assert.equal((await h.request()).terminate, true);
	assert.equal(h.counts.aborts, 0, "tool execution must not interrupt sibling tools");
	assert.deepEqual(h.emit("session_before_compact", { reason: "threshold" }), { cancel: true });
	assert.equal(h.emit("session_before_compact", { reason: "manual" }), undefined);
	assert.equal(h.emit("session_before_compact", { reason: "overflow" }), undefined);
	h.turn();
	assert.equal(h.counts.aborts, 1);
	h.emit("agent_settled", { aborted: true });
	assert.deepEqual(h.queued, ["/auto-handoff"]);
	await h.command("");
	await h.command("");
	assert.equal(h.counts.handoffs, 1);
	assert.equal(h.emit("session_before_compact", { reason: "threshold" }), undefined);
});

test("errors, cancellation, queued input, low or unknown usage/provider and busy handoff do not nudge", async () => {
	const h = host();
	await h.command("on");
	h.turn({ outcome: "error" });
	h.turn({ outcome: "aborted" });
	h.ctx.signal = AbortSignal.abort(); h.turn(); h.ctx.signal = undefined;
	h.ctx.pendingMessages = true; h.turn(); h.ctx.pendingMessages = false;
	h.ctx.percent = 59.99; h.turn(); h.ctx.percent = null; h.turn(); h.ctx.percent = NaN; h.turn(); h.ctx.percent = 60;
	h.ctx.model.provider = "unknown"; h.turn(); h.ctx.model.provider = "openai-codex";
	h.state.busy = true; h.turn(); h.state.busy = false;
	h.emit("agent_settled", { aborted: true });
	assert.deepEqual([h.nudges.length, h.counts.aborts, h.queued.length], [0, 0, 0]);
});

test("request tool rejects off, unnudged, busy, cancelled and queued-input states", async () => {
	const h = host();
	const rejected = async () => assert.equal((await h.request()).isError, true);
	await rejected();
	await h.command("on");
	await rejected();
	h.turn();
	h.state.busy = true; await rejected(); h.state.busy = false;
	h.ctx.signal = AbortSignal.abort(); await rejected(); h.ctx.signal = undefined;
	h.ctx.pendingMessages = true; await rejected(); h.ctx.pendingMessages = false;
	await h.command("off");
	await rejected();
});

test("input, cancellation or off after a request cancels the switch; a failed switch turns auto-handoff off", async () => {
	for (const boundary of ["input", "abort", "error", "settled", "queued-command", "off"]) {
		const h = host();
		await h.command("on");
		h.turn();
		await h.request();
		if (boundary === "input") h.ctx.pendingMessages = true;
		if (boundary === "abort") h.ctx.signal = AbortSignal.abort();
		if (boundary === "off") await h.command("off");
		if (boundary !== "settled") h.turn({ outcome: boundary === "error" ? "error" : "completed" });
		if (boundary === "queued-command") h.ctx.pendingMessages = true;
		h.emit("agent_settled", { aborted: true });
		await h.command("");
		assert.equal(h.counts.handoffs, 0, boundary);
	}
	const h = host(false);
	await h.command("on");
	h.turn();
	await h.request();
	h.turn();
	h.emit("agent_settled", { aborted: true });
	await h.command("");
	assert.equal(h.state.enabled, false);
	assert.match(h.notices.at(-1)!, /repeated failures/);
	h.turn();
	h.emit("agent_settled", { aborted: false });
	assert.equal(h.counts.handoffs, 1);
});

test("nudge survives on/on, reload, resume and tree without repetition; off/on rearms it", async () => {
	const h = host();
	await h.command("on");
	h.turn();
	await h.command("on");
	for (const reason of ["reload", "resume"]) {
		h.emit("session_start", { reason });
		h.turn();
	}
	h.emit("session_tree");
	h.turn();
	assert.equal(h.nudges.length, 1);
	assert.equal((await h.request()).terminate, true);
	await h.command("off");
	await h.command("on");
	h.turn();
	assert.equal(h.nudges.length, 2);
	h.entries.length = 0;
	h.emit("session_tree");
	assert.equal(h.state.enabled, false);
});
