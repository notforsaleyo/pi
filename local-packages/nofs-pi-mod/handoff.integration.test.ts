import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";

// Installed Pi SDK, isolated temp sessions/settings, fake providers only; no network or user-session access.
const packageDir = process.env.PI_TEST_PACKAGE;
const skip = !packageDir;
const sdk = skip ? undefined : await import(pathToFileURL(join(packageDir, "dist/index.js")).href);
const eventStream = skip ? undefined
	: await import(pathToFileURL(join(packageDir, "node_modules/@earendil-works/pi-ai/dist/utils/event-stream.js")).href);
const textOf = (message: any) => typeof message?.content === "string" ? message.content
	: (message?.content ?? []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n");
const modelDef = { id: "test", name: "Test", api: "openai-responses", baseUrl: "http://unused.invalid", reasoning: true,
	input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100_000, maxTokens: 4096 };

function reply(model: any, content: unknown[], stopReason = "stop", tokens = 10) {
	const stream = eventStream.createAssistantMessageEventStream();
	const failed = stopReason === "error" || stopReason === "aborted";
	const message = { role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), content, stopReason,
		...(stopReason === "error" ? { errorMessage: "test failure" } : {}),
		usage: { input: tokens, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: tokens + 1, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
	queueMicrotask(() => {
		stream.push({ type: "start", partial: message });
		stream.push(failed ? { type: "error", reason: stopReason, error: message } : { type: "done", reason: stopReason, message });
	});
	return stream;
}

async function fixture(t: any, prefix: string) {
	const cwd = await mkdtemp(join(tmpdir(), prefix));
	const f = { cwd, note: join(cwd, ".pi/handoff.md"), runtime: undefined as any, errors: [] as unknown[], notices: [] as string[] };
	t.after(async () => { await f.runtime?.dispose(); await rm(cwd, { recursive: true, force: true }); });
	return f;
}

type Options = { extension: (pi: any) => void; create: () => { model: any; thinkingLevel?: string }; tools?: string[]; settings?: object;
	bind?: (session: any) => object; ui?: object };

// Loads handoff.ts from disk like Pi does, next to a test extension that registers fake providers.
async function startPi(f: Awaited<ReturnType<typeof fixture>>, sessionManager: any, o: Options) {
	const { cwd } = f;
	f.runtime = await sdk.createAgentSessionRuntime(async ({ sessionManager, sessionStartEvent }: any) => {
		const services = await sdk.createAgentSessionServices({
			cwd, agentDir: cwd,
			settingsManager: sdk.SettingsManager.inMemory({ packages: [], retry: { enabled: false }, cacheWarming: "off", ...o.settings }),
			modelRuntime: await sdk.ModelRuntime.create({ authPath: join(cwd, "auth.json"), modelsPath: null, refreshOnCreate: false }),
			resourceLoaderOptions: { noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
				additionalExtensionPaths: [fileURLToPath(new URL("./handoff.ts", import.meta.url))], extensionFactories: [o.extension] },
		});
		const result = await sdk.createAgentSessionFromServices({ services, sessionManager, sessionStartEvent, tools: o.tools ?? [], ...o.create() });
		assert.deepEqual(services.resourceLoader.getExtensions().errors, []);
		return { ...result, services, diagnostics: services.diagnostics };
	}, { cwd, agentDir: cwd, sessionManager });
	const bind = async () => {
		const session = f.runtime.session;
		await session.bindExtensions({ mode: "tui", onError: (e: unknown) => f.errors.push(e), ...o.bind?.(session),
			uiContext: { notify: (s: string) => f.notices.push(s), setWidget() {}, ...o.ui } });
	};
	f.runtime.setRebindSession(bind);
	await bind();
	return f.runtime.session;
}

test("real Pi runtime: one nudge, model-chosen handoff, mode/model inheritance and failure recovery", { skip, timeout: 60_000 }, async (t) => {
	const scenarios = ["off", "plan", "spec", "bash", "no-request", "off-after-nudge", "input-after-request",
		"note-error", "cancel-switch", "existing-note", "new-input", "off-during-note"] as const;
	for (const scenario of scenarios) await t.test(scenario, { timeout: 8000 }, async (t) => {
		const f = await fixture(t, "pi-auto-handoff-integration-");
		const mode = ["plan", "spec"].includes(scenario) ? scenario : "bash";
		const requests: { model: any; prompt: string; messages: any[] }[] = [];
		const failures: unknown[] = []; // The agent loop swallows provider exceptions.
		let finishedTools = 0;
		let draft = "unsent draft";
		let generation = 0;
		let workStep = 0;
		const prompt = (text: string, options?: object) => void f.runtime.session.prompt(text, options);
		const probe = (id: string, n: number) => ({ type: "toolCall", id, name: "probe", arguments: { n } });
		const answer = (model: any, context: any, options: any) => {
			const lastPrompt = textOf(context.messages.findLast((m: any) => m.role === "user"));
			const done = (content: unknown[], stopReason = "stop") => reply(model, content, stopReason, 65_000);
			if (options?.signal?.aborted) return done([], "aborted");
			requests.push({ model, prompt: lastPrompt, messages: context.messages });
			if (lastPrompt.startsWith("You are writing a handoff note")) {
				assert.match(lastPrompt, /\n\nFocus for this note:\nFocus on the current task and the conversation since that task began\./);
				assert.equal(finishedTools, scenario === "spec" ? 3 : generation * 4, "initial, wrap-up and handoff sibling tools finish before summary");
				if (scenario === "new-input") prompt("New user request", { streamingBehavior: "followUp" });
				if (scenario === "off-during-note") prompt("/auto-handoff off");
				return scenario === "note-error" ? done([], "error") : done([{ type: "text", text: "Saved context: both probes completed." }]);
			}
			if (lastPrompt.startsWith("Continue only the unfinished work")) return done([{ type: "text", text: "Completed." }]);
			const nudges = context.messages.filter((m: any) => textOf(m).includes("Context usage has reached the automatic handoff threshold.")).length;
			workStep++;
			if (workStep === 2 && scenario !== "off") {
				assert.equal(nudges, 1, "one nudge must reach the model before wrap-up work");
				assert.equal(finishedTools, 2 + (generation - 1) * 4);
				if (scenario === "off-after-nudge") prompt("/auto-handoff off");
			}
			if (workStep === 3 && scenario !== "off") assert.equal(nudges, 1, "wrap-up must not repeat the nudge");
			const calls = workStep === 1 ? [probe(`probe-${generation}-1`, 1), probe(`probe-${generation}-2`, 2)]
				: workStep === 2 && scenario !== "off" ? [probe(`wrap-${generation}`, 3)]
				: workStep === 3 && !["off", "no-request", "off-after-nudge"].includes(scenario)
					? [{ type: "toolCall", id: `handoff-${generation}`, name: "request_handoff", arguments: {} },
						...(scenario === "spec" ? [] : [probe(`sibling-${generation}`, 4)])]
					: [];
			return calls.length ? done(calls, "toolUse") : done([{ type: "text", text: "Completed." }]);
		};
		const original = { ...modelDef, provider: "openai-codex" };
		const manager = sdk.SessionManager.create(f.cwd, join(f.cwd, "sessions"));
		manager.appendSessionInfo("작업명");
		manager.appendCustomEntry("agent-mode", { mode });
		const first = await startPi(f, manager, {
			tools: ["probe", "request_handoff"],
			settings: { compaction: { enabled: true } },
			create: () => {
				generation++;
				workStep = 0;
				return generation === 1 ? { model: original, thinkingLevel: "high" } : { model: { ...modelDef, provider: "anthropic" }, thinkingLevel: "low" };
			},
			ui: { getEditorText: () => draft, setEditorText: (s: string) => { draft = s; },
				select: () => { throw new Error("automatic handoff must not show a dialog"); } },
			bind: (session) => ({ commandContextActions: {
				waitForIdle: () => session.waitForIdle(), newSession: (options: any) => f.runtime.newSession(options) } }),
			extension: (pi) => {
				for (const provider of ["openai-codex", "anthropic"]) pi.registerProvider(provider, {
					api: "openai-responses", apiKey: "fake-test-key", baseUrl: "http://unused.invalid", models: [modelDef],
					streamSimple: (...args: [any, any, any]) => {
						try { return answer(...args); } catch (error) { failures.push(error); throw error; }
					},
				});
				pi.registerTool({ name: "probe", label: "Probe", description: "Test only",
					parameters: { type: "object", properties: { n: { type: "number" } }, required: ["n"] },
					async execute(_id: string, { n }: any, signal: AbortSignal) {
						await new Promise((resolve) => setTimeout(resolve, n === 1 ? 10 : 1));
						assert.equal(signal.aborted, false, "running tools must not be cancelled");
						finishedTools++;
						if (n === 4 && scenario === "input-after-request") prompt("New user request", { streamingBehavior: "followUp" });
						return { content: [{ type: "text", text: `probe ${n} complete` }], details: {} };
					},
				});
				if (scenario === "cancel-switch") pi.on("session_before_switch", () => ({ cancel: true }));
			},
		});
		const originalFile = first.sessionFile;
		if (scenario === "existing-note") {
			await mkdir(join(f.cwd, ".pi"));
			await writeFile(f.note, "Unconsumed note");
		}
		if (scenario !== "off") await first.prompt("/auto-handoff on");
		await first.prompt("Run both probes and finish the work.");
		assert.deepEqual([...f.errors, ...failures], []);
		assert.deepEqual(first.sessionManager.getBranch().filter((e: any) => e.message?.role === "toolResult" && e.message.isError), [],
			"all model-issued tools must execute successfully");
		assert(existsSync(originalFile), "original session must survive");
		assert.equal(finishedTools, scenario === "off" ? 2 : ["spec", "no-request", "off-after-nudge"].includes(scenario) ? 3 : 4);
		const enabled = () => (globalThis as any).__piAutoHandoff.enabled;
		const newRequests = () => requests.some((r) => r.prompt.startsWith("New user request"));

		if (!["plan", "spec", "bash"].includes(scenario)) {
			assert.equal(f.runtime.session, first, "only an accepted model request may switch sessions");
			assert.equal(enabled(), ["no-request", "input-after-request"].includes(scenario));
			assert.equal(f.notices.some((s) => s.includes("repeated failures")), ["note-error", "cancel-switch", "existing-note", "new-input"].includes(scenario));
			assert.equal(existsSync(f.note), ["cancel-switch", "existing-note"].includes(scenario));
			if (scenario === "existing-note") assert.equal(await readFile(f.note, "utf8"), "Unconsumed note");
			assert.equal(newRequests(), ["input-after-request", "new-input"].includes(scenario));
			const expected = { off: 2, "no-request": 3, "off-after-nudge": 3, "input-after-request": 5 } as Record<string, number>;
			if (scenario in expected) assert.equal(requests.length, expected[scenario]);
			return;
		}
		const assertHandedOff = (name: string, previousSession: string, requestCount: number) => {
			const { session } = f.runtime;
			const custom = (type: string) => session.sessionManager.getBranch().findLast((e: any) => e.type === "custom" && e.customType === type)?.data;
			assert.equal(session.sessionManager.getSessionName(), name, f.notices.join("\n"));
			assert.equal(session.sessionManager.getHeader().parentSession, originalFile);
			assert.deepEqual(custom("auto-handoff-lineage"), { rootSession: originalFile, previousSession });
			assert.deepEqual(custom("agent-mode"), { mode });
			assert.equal(session.model.provider, "openai-codex");
			assert.equal(session.thinkingLevel, "high");
			assert.equal(enabled(), true);
			assert.equal(draft, "unsent draft");
			assert.equal(requests.length, requestCount, "work, wrap-up, model handoff request, summary, continuation; no recursive summary");
			const resume = requests.at(-1)!;
			assert.match(resume.prompt, /^Continue only the unfinished work/);
			assert.equal(resume.model.provider, "openai-codex");
			assert(resume.messages.some((m: any) => textOf(m) === "Saved context: both probes completed."));
			assert.equal(existsSync(f.note), false);
			assert.deepEqual([...f.errors, ...failures], []);
		};
		assertHandedOff("작업명_1", originalFile, 5);
		if (scenario !== "bash") return;
		const firstHandoff = f.runtime.session.sessionFile;
		await f.runtime.session.prompt("Run both probes again for the next work item.");
		assertHandedOff("작업명_2", firstHandoff, 10);
		await f.runtime.newSession();
		assert.equal(enabled(), false, "a separate new session starts off");
	});
});

async function handoverFixture(t: any, prefix: string, scenario: string, onModel: () => void, extension: (pi: any) => void, o: Partial<Options> = {}) {
	const f = await fixture(t, prefix);
	const NOTE = "Original handoff context: preserve this exact text.\n\n## Task\nContinue tomorrow.";
	await mkdir(join(f.cwd, ".pi"));
	await writeFile(f.note, NOTE);
	const manager = scenario === "memory" ? sdk.SessionManager.inMemory(f.cwd) : sdk.SessionManager.create(f.cwd, join(f.cwd, "sessions"));
	const contexts: any[][] = [];
	const start = (sessionManager: any) => startPi(f, sessionManager, { ...o,
		create: () => ({ model: { ...modelDef, provider: "handover-test" }, thinkingLevel: "high" }),
		extension: (pi) => {
			pi.registerProvider("handover-test", { api: "openai-responses", baseUrl: "http://unused.invalid", models: [modelDef],
				...(scenario === "no-auth" ? {} : { apiKey: "fake-test-key" }),
				streamSimple: (model: any, context: any) => {
					contexts.push(context.messages);
					onModel();
					return reply(model, [{ type: "text", text: "Received." }], scenario === "provider-error" ? "error" : "stop");
				},
			});
			extension(pi);
		},
	});
	return { f, NOTE, manager, contexts, start };
}

test("handover checks durable delivery with the installed SDK", { skip, timeout: 30_000 }, async (t) => {
	for (const scenario of ["success", "fresh", "handled", "transformed", "no-auth", "provider-error", "memory", "replaced-note", "concurrent", "delayed"]) {
		await t.test(scenario, async (t) => {
			let started!: () => void;
			const requestStarted = new Promise<void>((resolve) => { started = resolve; });
			const { f, NOTE, manager, contexts, start } = await handoverFixture(t, "pi-handover-test-", scenario, () => {
				started();
				if (scenario === "replaced-note") writeFileSync(f.note, "A newer note");
			}, (pi) => pi.on("input", async (event: any) => {
				if (event.source !== "extension") return;
				if (scenario === "delayed") await new Promise((resolve) => setTimeout(resolve, 2000));
				if (scenario === "handled") return { action: "handled" };
				if (scenario === "transformed") return { action: "transform", text: "Different text" };
			}));
			// An old copy must not be mistaken for a newly delivered message.
			if (scenario === "fresh") assert.equal(existsSync(manager.getSessionFile()), false);
			else manager.appendMessage({ role: "user", content: NOTE, timestamp: Date.now() });
			const priorIds = new Set(manager.getBranch().map((e: any) => e.id));
			const session = await start(manager);
			if (scenario === "concurrent") await Promise.all([session.prompt("/handover"), session.prompt("/handover")]);
			else await session.prompt("/handover");
			if (scenario === "delayed") {
				assert(existsSync(f.note), "timeout must preserve the note");
				await requestStarted;
			}
			await session.waitForIdle();
			const keepsFile = ["handled", "transformed", "no-auth", "memory", "replaced-note", "delayed"].includes(scenario);
			assert.equal(existsSync(f.note), keepsFile, f.notices.join("\n"));
			if (keepsFile) assert.equal(await readFile(f.note, "utf8"), scenario === "replaced-note" ? "A newer note" : NOTE);
			else {
				const delivered = manager.getBranch().filter((e: any) => !priorIds.has(e.id) && e.message?.role === "user" && textOf(e.message) === NOTE);
				assert.equal(delivered.length, 1);
				const saved = (await readFile(manager.getSessionFile(), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
				assert(saved.some((e: any) => e.id === delivered[0].id), "file deletion must follow persistence");
			}
			assert.equal(contexts.length, ["handled", "no-auth"].includes(scenario) ? 0 : 1);
			if (scenario !== "no-auth") assert.deepEqual(f.errors, []);
		});
	}
});

test("deferred handover persists and resumes without a model call", { skip, timeout: 30_000 }, async (t) => {
	const scenarios = ["fresh", "existing", "no-auth", "memory", "write-failure", "note-write-failure", "not-saved", "shutdown-state",
		"rpc-draft", "continue-without-resume", "replaced-note", "concurrent"];
	for (const scenario of scenarios) await t.test(scenario, async (t) => {
		let agentStarts = 0;
		let shutdowns = 0;
		let editorCalls = 0;
		const visibleNotes: string[] = [];
		const { f, NOTE, manager, contexts, start } = await handoverFixture(t, "pi-handover-defer-", scenario, () => {}, (pi) => {
			pi.on("agent_start", () => { agentStarts++; });
			pi.on("input", (event: any) => { assert.notEqual(event.source, "extension", "defer must bypass prompt dispatch"); });
			pi.on("session_before_switch", () => { assert.fail("defer must not replace the runtime"); });
			pi.on("session_shutdown", () => {
				shutdowns++;
				if (scenario === "shutdown-state") pi.appendEntry("shutdown-probe", { saved: true });
			});
		}, {
			ui: { getEditorText: () => { editorCalls++; return ""; }, setEditorText: () => { editorCalls++; } },
			bind: (session) => {
				session.subscribe((event: any) => {
					if (event.type !== "message_end" || event.message.role !== "custom" || !event.message.display) return;
					visibleNotes.push(textOf(event.message));
					if (scenario === "replaced-note") writeFileSync(f.note, "A newer note");
				});
				return { mode: scenario === "rpc-draft" ? "rpc" : "tui" };
			},
		});
		const noteInContext = (messages: any[]) => messages.filter((m: any) => m.role === "user" && textOf(m) === NOTE).length;
		manager.appendSessionInfo("내일 이어 할 작업");
		if (scenario === "existing" || scenario === "not-saved") manager.appendMessage({ role: "user", content: "Earlier context", timestamp: Date.now() });
		const sessionFile = manager.getSessionFile();
		const session = await start(manager);
		if (scenario === "fresh") assert.equal(existsSync(sessionFile), false, "named empty sessions are not saved yet");
		if (scenario === "write-failure") await mkdir(sessionFile, { recursive: true });
		if (scenario === "note-write-failure") manager.appendCustomMessageEntry = () => { throw new Error("test note write failure"); };
		if (scenario === "not-saved") manager.appendCustomMessageEntry = () => "not-written";
		if (scenario === "concurrent") await Promise.all([session.prompt("/handover --defer"), session.prompt("/handover --defer")]);
		else await session.prompt("/handover --defer");
		await session.waitForIdle();
		assert.deepEqual([contexts.length, agentStarts, shutdowns, editorCalls], [0, 0, 0, 0], "no model call, shutdown hooks or editor access");
		assert.equal(f.runtime.session, session, "defer must keep the live runtime and its extension state");
		if (scenario === "note-write-failure") assert(f.errors.some((e: any) => String(e.error ?? e).includes("test note write failure")), JSON.stringify(f.errors));
		else assert.deepEqual(f.errors, []);
		const keepsFile = ["memory", "write-failure", "note-write-failure", "not-saved", "replaced-note"].includes(scenario);
		assert.equal(existsSync(f.note), keepsFile, f.notices.join("\n"));
		if (keepsFile) assert.equal(await readFile(f.note, "utf8"), scenario === "replaced-note" ? "A newer note" : NOTE);
		if (["memory", "write-failure", "note-write-failure", "not-saved"].includes(scenario)) {
			assert(!manager.getBranch().some((e: any) => e.type === "custom_message" && e.content === NOTE));
			assert(f.notices.some((s) => s.includes(scenario === "memory" ? "non-persistent" : "Failed")), f.notices.join("\n"));
			return;
		}
		assert.deepEqual(visibleNotes, [NOTE], "the UI receives the note through the normal visible message event");
		assert(session.messages.some((m: any) => m.role === "custom" && textOf(m) === NOTE), "live context must include the note immediately");
		if (scenario === "continue-without-resume") {
			await session.prompt("Continue now.");
			assert.deepEqual(contexts.map(noteInContext), [1]);
			return;
		}

		await f.runtime.dispose();
		const listed = await sdk.SessionManager.list(f.cwd, join(f.cwd, "sessions"));
		assert.deepEqual(listed.map((s: any) => [s.id, s.name]), [[manager.getSessionId(), "내일 이어 할 작업"]], "same session, now on disk");
		const reopened = sdk.SessionManager.open(sessionFile);
		const branch = reopened.getBranch();
		const request = branch.find((e: any) => e.message?.role === "user" && textOf(e.message) === "/handover --defer");
		const notes = branch.filter((e: any) => e.type === "custom_message" && e.customType === "handover-note" && e.content === NOTE);
		assert.deepEqual(notes.map((e: any) => e.details.requestId), [request?.id], "the real command is recorded once, linked to its note");
		assert(request && !branch.some((e: any) => e.message?.role === "assistant"));
		if (scenario === "existing") assert(branch.some((e: any) => textOf(e.message) === "Earlier context"));
		if (scenario === "shutdown-state") assert(branch.some((e: any) => e.customType === "shutdown-probe"));

		const resumed = await start(reopened);
		assert.equal(contexts.length, 0, "resuming must not call the model either");
		if (scenario === "shutdown-state") {
			resumed.sessionManager.appendCustomEntry("after-resume", {});
			assert(sdk.SessionManager.open(sessionFile).getBranch().some((e: any) => e.customType === "shutdown-probe"),
				"later writes must not drop shutdown state from the active branch");
		}
		if (scenario !== "no-auth") {
			await resumed.prompt("Continue now.");
			assert.deepEqual(contexts.map(noteInContext), [1], "only an explicit prompt starts the model, with the note once");
		}
		assert.deepEqual(f.errors, []);
	});
});
