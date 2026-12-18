import assert from "node:assert/strict";
import { after, test } from "node:test";
import agentModes, { annotateMessages } from "./index.ts";

const originalDepth = process.env.PI_SUBAGENT_DEPTH;
const setDepth = (depth: string | undefined) => {
	if (depth === undefined) delete process.env.PI_SUBAGENT_DEPTH;
	else process.env.PI_SUBAGENT_DEPTH = depth;
};
after(() => setDepth(originalDepth));

test("subagents register no mode hooks or shortcuts at any positive depth", () => {
	const api = new Proxy({}, { get: (_target, key) => assert.fail(`child must not access ExtensionAPI.${String(key)}`) });
	for (const depth of ["1", "2", "3"]) {
		setDepth(depth);
		agentModes(api as any);
	}
});

test("parent retains mode prompt, reminders, restoration and Shift+Tab", async () => {
	for (const depth of [undefined, "0"]) {
		setDepth(depth);
		const hooks: Record<string, any> = {};
		const entries: any[] = [];
		let cycle: any;
		agentModes({
			on: (name: string, handler: any) => { hooks[name] = handler; },
			registerShortcut: (key: string, options: any) => { assert.equal(key, "shift+tab"); cycle = options.handler; },
			appendEntry: (customType: string, data: any) =>
				entries.push({ type: "custom", customType, data, timestamp: new Date(1).toISOString() }),
		} as any);
		const ctx = { hasUI: false, sessionManager: { getEntries: () => entries } };
		hooks.session_start({}, ctx);
		const event = { systemPromptOptions: { sections: {} as Record<string, string> } };
		hooks.before_agent_start(event);
		assert.match(event.systemPromptOptions.sections.agent_modes, /PLAN, SPEC, BASH/);
		const message = { role: "user", content: "Task", timestamp: 10 };
		const mode = () => hooks.context({ messages: [message] }, ctx).messages[0].content.at(-1).text;
		assert.match(mode(), /Current mode: PLAN/);
		for (const expected of ["SPEC", "BASH", "PLAN"]) {
			await cycle(ctx);
			assert.match(mode(), new RegExp(`Current mode: ${expected}`));
		}
		await cycle(ctx);
		hooks.session_start({}, ctx);
		await cycle(ctx);
		assert.match(mode(), /Current mode: BASH/, "restored SPEC must cycle to BASH");
		assert.equal(message.content, "Task");
	}
});

test("a mid-turn mode change is announced once, on the first later toolResult", () => {
	const result = (timestamp: number) => ({ role: "toolResult", content: [], timestamp });
	const out = annotateMessages([{ role: "user", content: "go", timestamp: 1 }, result(5), result(9)], [{ at: 3, mode: "bash" }]);
	const reminder = (label: string) => `<system-reminder>Current mode: ${label}</system-reminder>`;
	assert.deepEqual(out.map((m) => m.content.at(-1)?.text), [reminder("PLAN"), reminder("BASH"), undefined]);
});
