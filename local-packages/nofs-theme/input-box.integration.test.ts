import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { bold, dim, fg, gauge, thinkingLabel } from "./colors.ts";

const pkg = process.env.PI_TEST_PACKAGE;
const load = (path: string) => import(pathToFileURL(join(pkg!, path)).href);
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
// One braille cell per column with exactly one dot in each dot column.
const isWave = (line: string, width: number) => [...line].length === width &&
	[...line].every((c) => /[\u2800-\u28FF]/.test(c) && (c.charCodeAt(0) - 0x2800).toString(2).replaceAll("0", "").length === 2);

test("input box and chat message box on the installed pi SDK", { skip: !pkg }, async (t) => {
	const [sdk, tui, theme, { KeybindingsManager }, { loadExtensions }] = await Promise.all([
		"dist/index.js", "node_modules/@earendil-works/pi-tui/dist/index.js", "dist/modes/interactive/theme/theme.js",
		"dist/core/keybindings.js", "dist/core/extensions/loader.js",
	].map(load));
	sdk.initTheme("dark", false);
	delete process.env.PI_CACHE_RETENTION;
	const keybindings = new KeybindingsManager({});
	tui.setKeybindings(keybindings);
	const originalRender = sdk.UserMessageComponent.prototype.render;
	// The /pua choice is saved in the agent dir; point it at a temporary one.
	const agentDir = mkdtempSync(join(tmpdir(), "nofs-theme-"));
	process.env.PI_CODING_AGENT_DIR = agentDir;
	t.after(() => rmSync(agentDir, { recursive: true, force: true }));
	const loadInputBox = () => loadExtensions([fileURLToPath(new URL("./input-box.ts", import.meta.url))], fileURLToPath(new URL(".", import.meta.url)));
	const loaded = await loadInputBox();
	assert.deepEqual(loaded.errors, []);
	assert.equal((globalThis as any).__piPua, true, "PUA braille by default");
	(globalThis as any).__piPua = false; // the checks below read standard braille
	const ext = loaded.extensions[0];
	let level = "high";
	loaded.runtime.getThinkingLevel = () => level;
	loaded.runtime.setThinkingLevel = (value: string) => { level = value; };

	const g = globalThis as any;
	const rgb = [224, 108, 117];
	const mode = { label: "BASH", rgb, style: (s: string) => `\x1b[1;38;2;224;108;117m${s}\x1b[0m` };
	g.__piAgentMode = mode;
	const terminal = { terminal: { rows: 40, columns: 80 }, requestRender() {} };
	let editor: any, statusWidget: any;
	let contextPercent: number | null = 10;
	const notes: string[] = [];
	const ctx: any = {
		sessionManager: { getSessionId: () => "test" }, hasUI: true, isIdle: () => true,
		model: { provider: "openai-codex", id: "test" },
		getContextUsage: () => ({ percent: contextPercent }),
		ui: {
			setWidget(key: string, factory?: Function) {
				if (key === "nofs-status") statusWidget = factory?.(terminal, theme.theme);
			},
			notify: (text: string) => notes.push(text), theme: { fg: (_: string, s: string) => s },
			setEditorComponent(factory: Function) { editor = factory(terminal, theme.getEditorTheme(), keybindings); },
		},
	};
	const run = (name: string, args: string) => ext.commands.get(name).handler(args, ctx);
	const emit = async (name: string, event = {}) => {
		for (const handler of ext.handlers.get(name) ?? []) await handler(event, ctx);
	};
	await emit("session_start");
	t.after(() => emit("session_shutdown"));
	editor.focused = true;
	const plain = (text: string): string => tui.stripTerminalSequences(text);
	const fits = (lines: string[], width: number) => {
		for (const line of lines) assert(tui.visibleWidth(line) <= width, `width ${width}: ${JSON.stringify(line)}`);
	};
	const mouse = (type: string, x: number, y: number, width = 80) =>
		editor.handleMouse({ type, button: "left", x, y, width, height: editor.render(width).length });

	await t.test("every row fits; the message box wraps the original render in black rules on gray", () => {
		for (const width of [11, 12, 24, 80]) {
			editor.setText("한글 wide text\nsecond line");
			const lines = editor.render(width);
			fits(lines, width);
			assert.equal(lines.join("").split(tui.CURSOR_MARKER).length - 1, 1);
		}
		// Force a visible bold style even when the test runner has no TTY.
		const markdownTheme = { ...theme.getMarkdownTheme(), bold: (text: string) => `\x1b[1m${text}\x1b[22m` };
		const markers = (rows: string[]) => rows.join("\n").match(/\x1b\]133;[ABC]\x07/g);
		const samples = ["**bold**\n\n`code`\n\n[link](https://example.com)", "\n\nfirst\n\nlast\n\n", "```text\nfirst\n\nlast\n```", "> quote", ""];
		for (const appearance of ["dark", "light"]) {
			sdk.initTheme(appearance, false);
			for (const width of [11, 12, 24, 80]) for (const padding of [0, 2]) for (const text of samples) {
				const message = new sdk.UserMessageComponent(text, markdownTheme, padding);
				const lines: string[] = message.render(width);
				fits(lines, width);
				const original: string[] = originalRender.call(message, width < 12 ? width : width - 1);
				if (width < 12) {
					assert.deepEqual(lines, original);
					continue;
				}
				assert.equal(lines[0], `\x1b[30m${"─".repeat(width)}\x1b[39m`);
				assert.equal(lines.at(-1), lines[0]);
				assert.deepEqual(lines.slice(1, -1).map((line) => plain(line).trimEnd()), original.map((line) => plain(line).trimEnd()));
				for (const line of lines.slice(1, -1)) assert(line.startsWith("\x1b[48;2;238;238;238m") && line.endsWith("\x1b[0m"));
				assert.deepEqual(markers(lines), markers(original));
				if (text) assert.equal(markers(lines)?.length, 3);
				assert.deepEqual(message.render(width), lines, "repeated renders must not mutate cached content");
				if (width >= 24 && text.startsWith("**")) {
					assert(!plain(lines.join("")).includes("**bold**"));
					assert(lines.join("").includes("\x1b[1m"), "Markdown bold must be styled");
				}
			}
		}
		sdk.initTheme("dark", false);
	});

	await t.test("top border, meta row and bottom wave", async () => {
		ctx.model.provider = "anthropic";
		await emit("model_select", { model: ctx.model });
		g.__piAutoHandoff = { enabled: true };
		g.__piCacheTimerAt = Date.now() + 500; // shows a stable 5:00
		editor.setText("한글 input");
		const lines: string[] = editor.render(100);
		fits(lines, 100);
		const head = fg(rgb, "── ") + mode.style("BASH") + fg(rgb, " ── ") + fg(rgb, gauge(10, 100)) + " " + bold(fg(rgb, "10%")) + fg(rgb, " ") +
			fg(rgb, "── ") + bold(fg(rgb, "5:00")) + " " + fg(rgb, "█".repeat(20)) + fg(rgb, " ");
		assert(lines[0]!.startsWith(head), JSON.stringify(lines[0]));
		assert(lines[0]!.endsWith(fg(rgb, ` ${bold("auto-handoff")} ──`)));
		assert(lines.at(-2)!.includes(`${bold("test")}  ${dim("anthropic")}  ${thinkingLabel("high")}`));
		assert(!lines.some((line) => /\x1b\[48[;:]/.test(line)), "no background tint");
		assert(lines.at(-1)!.startsWith(`\x1b[38;2;${rgb.join(";")}m`) && isWave(plain(lines.at(-1)!), 100));

		// The middle fill keeps >= 2 cells: "── BASH ── ⣀⠀ 10% " (18) + timer (29) + " auto-handoff ──" (16).
		const top = (width: number) => plain(editor.render(width)[0]);
		assert(top(65).includes("█") && top(65).endsWith(" auto-handoff ──"));
		assert(!top(64).includes("█") && top(64).endsWith(" auto-handoff ──"));
		assert(top(36).endsWith(" auto-handoff ──") && !top(35).includes("auto-handoff"));
		g.__piAutoHandoff = { enabled: false };
		assert(!top(100).includes("auto-handoff"));

		g.__piCacheTimerAt = 0; // long expired
		assert(editor.render(100)[0].includes(fg(rgb, "░".repeat(20))));
		assert(top(100).includes(`0:00 ${"░".repeat(20)}`));
		contextPercent = null;
		assert(editor.render(100)[0].includes(`${fg(rgb, gauge(0, 100))} ${dim(fg(rgb, "?"))}`));
		contextPercent = 10;
		process.env.PI_CACHE_RETENTION = "long";
		g.__piCacheTimerAt = Date.now() + 500;
		assert(top(100).includes(`1:00:00 ${"█".repeat(20)}`), "long retention on Anthropic is one hour");
		delete process.env.PI_CACHE_RETENTION;
		ctx.model.provider = "openai-codex";
		await emit("model_select", { model: ctx.model });
		assert(!top(100).includes("░"), "no cache timer for OpenAI providers");
		editor.setText("");
	});

	await t.test("the display loop flows the wave, typing pulses it, /animation and /pua switch it", async () => {
		const bottom = (width = 80) => plain(editor.render(width).at(-1));
		const edge = (line: string) => [...line].some((c) => (c.charCodeAt(0) - 0x2800) & 0xC9); // top/bottom dot rows
		const before = bottom();
		await sleep(350);
		assert.notEqual(bottom(), before);
		assert(isWave(bottom(), 80) && !edge(bottom()), "the idle wave stays in the middle rows");
		editor.handleInput("x");
		let reacted = false;
		for (let i = 0; i < 15 && !reacted; i++) {
			await sleep(100);
			reacted = edge(bottom());
		}
		assert(reacted, "the pulse lifts the wave into the outer rows");
		editor.setText("");

		// Work start: the line snaps flat (pulses included), then busy waves come back.
		const within = async (ms: number, ok: () => boolean) => {
			for (const end = Date.now() + ms; Date.now() < end; await sleep(25)) if (ok()) return true;
			return false;
		};
		await emit("agent_start");
		assert(await within(800, () => bottom() === "⠤".repeat(80)), "the wave snaps flat");
		assert(await within(2500, () => edge(bottom())), "busy waves come back");
		level = "max";
		const narrowMeta = editor.render(55).at(-2);
		await sleep(150);
		assert.equal(editor.render(55).at(-2), narrowMeta, "MAX colors are static");
		assert(isWave(bottom(56), 56));
		level = "high";
		await emit("agent_settled");

		await run("animation", "off");
		assert.equal(bottom(40), "─".repeat(40));
		assert.equal(bottom(56), "─".repeat(56), "widening preserves /animation off");
		assert.equal(bottom(55), "─".repeat(55));
		await run("animation", "on");
		assert.equal(bottom(55), "─".repeat(55), "narrow mode overrides /animation on");
		assert(isWave(bottom(56), 56));
		assert(!ext.commands.has("braille"));
		await run("pua", "on");
		assert.match(bottom(80), /^[\uF000-\uF0FF]{80}$/);
		assert.equal(bottom(55), "─".repeat(55));
		assert.match(plain(editor.render(55)[0]), /[\u2800-\u28FF]{2}/);
		assert.match(bottom(56), /^[\uF000-\uF0FF]{56}$/);
		assert(editor.render(56)[0].includes(fg(rgb, gauge(10, 56))));
		assert.match(plain(editor.render(56)[0]), /\uF106 10%/);
		await run("pua", "");
		assert(isWave(bottom(56), 56));
		assert.match(plain(editor.render(56)[0]), /[\u2800-\u28FF]{2} 10%/);
		await run("pua", "off");
		await run("pua", "bad");
		assert.equal(g.__piPua, false);
		assert.deepEqual(JSON.parse(readFileSync(join(agentDir, "nofs-theme-state.json"), "utf8")), { pua: false });
		g.__piPua = true;
		await loadInputBox();
		assert.equal(g.__piPua, false, "the saved choice survives a restart");
		assert.deepEqual(notes, [
			"애니메이션(무지개, 물결) 꺼짐 (현재 세션)", "애니메이션(무지개, 물결) 켜짐 (현재 세션)",
			"PUA 글리프 켜짐 (물결, 스피너, 컨텍스트 미터)", "PUA 글리프 꺼짐 (표준 점자)", "PUA 글리프 꺼짐 (표준 점자)", "사용법: /pua [on|off]",
		]);
	});

	await t.test("Pi's four statuses share a spinner, not the input border", async (t) => {
		const indicators = await load("dist/modes/interactive/components/status-indicator.js");
		t.mock.timers.enable({ apis: ["setInterval"] });
		const line = (width = 80) => plain(statusWidget.render(width)[0]).trim();
		const show = (status: any, label: string) => {
			t.after(() => status.dispose());
			editor.setWorkingStatusIndicator(status);
			assert(line().startsWith("⠉⠉ " + label));
			assert(!plain(editor.render(80).join("")).toUpperCase().includes(label.toUpperCase()));
			fits(statusWidget.render(12), 12);
		};
		assert.equal(editor.embedWorkingStatus, true);
		assert.equal(statusWidget, undefined);
		level = "max";
		show(new indicators.WorkingStatusIndicator(terminal, "Working", undefined, mode.style), "WORKING");
		show(new indicators.CompactionStatusIndicator(terminal, "manual", mode.style), "COMPACTING CONTEXT...");
		level = "xhigh";
		assert.equal(statusWidget.render(80)[0], fg([220, 0, 0], " " + line()));
		level = "high";
		show(new indicators.BranchSummaryStatusIndicator(terminal), "Summarizing branch...");
		show(new indicators.RetryStatusIndicator(terminal, 1, 3, 5000), "Retrying (1/3) in 5s...");
		await run("pua", "on");
		assert.match(line(56), /^[\uF000-\uF0FF]{2} Retrying/);
		assert.match(line(55), /^⡁⢈ Retrying/);
		assert.match(line(56), /^[\uF000-\uF0FF]{2} Retrying/);
		await run("pua", "off");
		assert.match(line(), /^⠉⠉ Retrying/);
		t.mock.timers.tick(1000);
		assert.match(line(), /^⠏\u2800 Retrying \(1\/3\) in 4s/);
		editor.setWorkingStatusIndicator(undefined);
		assert.equal(statusWidget, undefined);
	});

	await t.test("subscription usage is appended to the meta row only when it fits", async () => {
		ctx.model.provider = "anthropic";
		const now = Date.now();
		await emit("after_provider_response", { status: 200, headers: {
			"anthropic-ratelimit-unified-7d-utilization": "0.67",
			"anthropic-ratelimit-unified-7d-reset": String((now + 7 * 86400_000 * 0.4) / 1000),
			"anthropic-ratelimit-unified-5h-utilization": "1",
			"anthropic-ratelimit-unified-5h-reset": String((now + 60_000) / 1000),
		} });
		const meta = (width: number) => editor.render(width).at(-2);
		assert(plain(meta(100)).includes("high  W-7%p 5h 100%"));
		assert.equal(plain(meta(56)).trimEnd(), "test  ◆◆ high  W-7%p 5h 100%");
		assert.equal(plain(meta(57)).trimEnd(), "test  anthropic  ◆◆ high  W-7%p 5h 100%");
		// Without the provider, the 28-cell row fits at width 29 (one cell of padding).
		assert(plain(meta(29)).includes("W-7%p") && !plain(meta(28)).includes("W-"));
		ctx.model.provider = "openai-codex";
		assert(plain(meta(100)).trimEnd().endsWith("high  W--"));
	});

	await t.test("the thinking cycle key bypasses the noisy built-in handler", () => {
		let noisyCalls = 0;
		ctx.model.reasoning = true;
		editor.onAction("app.thinking.cycle", () => noisyCalls++);
		editor.handleInput("\x1b[Z"); // default Shift+Tab binding
		assert.equal(level, "off");
		editor.handleInput("\x1b[Z");
		assert.equal(level, "minimal");
		assert.equal(noisyCalls, 0);
		delete ctx.model.reasoning;
		level = "high";
	});

	await t.test("body clicks match the base editor's wrapped and scrolled rows; decorations only focus", () => {
		const base = new sdk.CustomEditor(terminal, theme.getEditorTheme(), keybindings, { paddingX: 0 });
		const value = Array.from({ length: 20 }, (_, i) => `row${i} 한글 abcdefghijklmnop`).join("\n");
		for (const width of [12, 24, 80]) {
			editor.setText(value);
			base.setText(value);
			editor.render(width);
			base.render(width - 1);
			for (const y of [1, base.renderedVisibleLineCount]) {
				mouse("click", 2, y + 1, width);
				base.handleMouse({ type: "click", button: "left", x: 2, y, width: width - 1 });
				assert.deepEqual(editor.getCursor(), base.getCursor());
			}
		}
		editor.setText("alpha\nbravo\n한글");
		for (const y of [0, 1, 5, 6, 7]) assert.deepEqual(mouse("click", 0, y), { handled: true, focus: true });
		assert.equal(mouse("drag", 0, 0), undefined, "drags on decorations stay available for selection");
		assert.deepEqual(editor.getCursor(), { line: 2, col: 2 });
		mouse("click", 1, 1, 11); // below 12 columns the base editor handles everything
		assert.deepEqual(editor.getCursor(), { line: 0, col: 1 });
	});

	await t.test("autocomplete fits and clicks select the displayed item", async () => {
		editor.setAutocompleteProvider(new tui.CombinedAutocompleteProvider([
			{ name: "alpha", description: "first" }, { name: "beta", description: "second" },
		], process.cwd()));
		for (const width of [12, 24, 80]) {
			editor.setText("");
			editor.handleInput("/");
			await editor.autocompleteRequestTask;
			fits(editor.render(width), width);
			assert(editor.renderedAutocompleteHeight >= 2);
			const y = editor.renderedVisibleLineCount + 5 + 1;
			mouse("press", 2, y, width);
			mouse("click", 2, y, width);
			assert.equal(editor.getText().trim(), "/beta");
		}
	});
});
