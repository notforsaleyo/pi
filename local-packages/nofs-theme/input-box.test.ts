import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
import vm from "node:vm";
import { addPulse, createWave, gauge, stepWave, waveLine } from "./colors.ts";
import { createSubscriptionUsage } from "./subscription-usage.ts";

const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");
const columns = (text: string) => [...plain(text)].length;

test("auto-handoff sits at the top right only when enabled and fitting; lower border is the mode-colored braille wave", () => {
	const source = stripTypeScriptTypes(readFileSync(new URL("./input-box.ts", import.meta.url), "utf8"))
		.replace(/^import[^;]+;\r?$/gm, "")
		.replace(/import\.meta\.url/g, '"file:///test/input-box.ts"')
		.replace(/export default function\s*\(pi\s*\)/, "function install(pi)");
	const events = new Map<string, Function>();
	const commands = new Map<string, any>();
	let editor: any;
	let renders = 0;
	let forwarded = 0;
	let thinking = "high";
	const sandbox: any = {
		createSubscriptionUsage,
		getSupportedThinkingLevels: () => ["low", "high"],
		gauge, waveLine, createWave, stepWave, addPulse,
		CustomEditor: class {
			render() { return ["top", "input", "bottom"]; }
			handleInput() { forwarded++; }
			getText() { return ""; }
		},
		UserMessageComponent: class { render() { return []; } },
		readFileSync: () => '{"cacheTimerSeconds":300,"cacheTimerWidth":20}',
		URL, process: { env: {} },
		setInterval: () => 1, clearInterval() {},
		setAnimationEnabled() {}, FRAME_MS: 50,
		bold: (s: string) => s, dim: (s: string) => s,
		fg: (rgb: number[], s: string) => `\x1b[38;2;${rgb.join(";")}m${s}\x1b[39m`,
		thinkingLabel: () => "high", rainbowLabel: (s: string) => s,
		visibleWidth: columns,
		truncateToWidth: (s: string, width: number) => columns(s) <= width ? s : [...plain(s)].slice(0, width).join(""),
		wrapTextWithAnsi: (s: string) => [s],
		RED: [220, 0, 0], ORANGE: [255, 128, 0],
		__piAgentMode: { label: "BASH", rgb: [224, 108, 117], style: (s: string) => s },
	};
	vm.createContext(sandbox);
	vm.runInContext(source, sandbox);
	sandbox.install({
		events: { on() {} },
		on: (name: string, fn: Function) => events.set(name, fn),
		registerCommand: (name: string, command: any) => commands.set(name, command),
		getThinkingLevel: () => thinking, setThinkingLevel: (level: string) => { thinking = level; },
	});
	const ctx = {
		hasUI: true, isIdle: () => true,
		model: { provider: "openai-codex", id: "test", reasoning: true },
		getContextUsage: () => ({ percent: 10 }),
		ui: {
			setWidget() {}, setWorkingIndicator() {}, theme: { fg: (_: string, s: string) => s },
			setEditorComponent(factory: Function) {
				editor = factory({ requestRender: () => renders++ }, {}, { matches: (data: string) => data === "cycle" });
			},
		},
	};
	events.get("session_start")!({}, ctx);
	for (const width of [12, 40, 80, 160]) {
		for (const enabled of [false, true, false]) {
			sandbox.__piAutoHandoff = { enabled };
			const lines: string[] = editor.render(width);
			const bottom = lines.at(-1)!;
			assert.equal(plain(bottom), waveLine(width, createWave())); // the stubbed display timer never ticks
			assert.match(bottom, /^\x1b\[38;2;224;108;117m/);
			assert(columns(lines[0]!) <= width);
			// "── BASH ── ⣀⠀ 10% " (18) + " auto-handoff ──" (16) + 2 line cells
			assert.equal(plain(lines[0]!).endsWith(" auto-handoff ──"), enabled && width >= 36);
			if (width >= 40) assert(plain(lines[0]!).startsWith("── BASH ── "));
		}
	}
	sandbox.__piInputBox.requestRender();
	assert.equal(renders, 1);

	// /braille switches glyphs at runtime: pua, toggle back, invalid input leaves the state alone.
	const notes: string[] = [];
	const commandCtx = { ui: { notify: (message: string) => notes.push(message) } };
	commands.get("braille").handler("pua", commandCtx);
	assert.equal(sandbox.__piBraillePua, true);
	commands.get("braille").handler("", commandCtx);
	assert.equal(sandbox.__piBraillePua, false);
	commands.get("braille").handler("bad", commandCtx);
	assert.equal(sandbox.__piBraillePua, false);
	assert.equal(renders, 3);
	assert.equal(notes.length, 3);

	// /animation off turns the wave into the same plain line as the top border; on brings it back.
	const bottomAt = (width: number) => plain(editor.render(width).at(-1));
	commands.get("animation").handler("off", commandCtx);
	assert.equal(bottomAt(40), "─".repeat(40));
	commands.get("animation").handler("on", commandCtx);
	assert.equal(bottomAt(40), waveLine(40, createWave()));

	// Cycling uses the public setter, not the base handler that emits a status message.
	editor.handleInput("cycle");
	assert.equal(thinking, "low");
	editor.handleInput("cycle");
	assert.equal(thinking, "high");
	assert.equal(forwarded, 0);
	editor.handleInput("ordinary input");
	ctx.model.reasoning = false;
	editor.handleInput("cycle");
	assert.equal(forwarded, 2);

	assert(plain(editor.render(160).at(-2)).includes("high  W--"));
	// "test  openai-codex  high" (24) + 2 + "W--" (3) fits inner 29 at width 30, not inner 28 at width 29.
	assert(plain(editor.render(30).at(-2)).includes("W--"));
	assert(!plain(editor.render(29).at(-2)).includes("W--"));
	ctx.model.provider = "anthropic";
	const now = Date.now();
	events.get("after_provider_response")!({ headers: {
		"anthropic-ratelimit-unified-7d-utilization": "0.42",
		"anthropic-ratelimit-unified-7d-reset": String((now + 7 * 86400_000 * 0.4) / 1000),
		"anthropic-ratelimit-unified-5h-utilization": "1",
		"anthropic-ratelimit-unified-5h-reset": String((now + 60_000) / 1000),
	} }, ctx);
	assert(plain(editor.render(160).at(-2)).includes("high  W+18%p 5h 100%"));

	events.get("session_shutdown")!();
});
