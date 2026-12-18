import assert from "node:assert/strict";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";
import { fg, gauge } from "./colors.ts";

// One braille cell per column with exactly one dot in each dot column.
const isWave = (line: string, width: number) => [...line].length === width &&
  [...line].every((c) => /[\u2800-\u28FF]/.test(c) && (c.charCodeAt(0) - 0x2800).toString(2).replaceAll("0", "").length === 2);

const packageDir = process.env.PI_TEST_PACKAGE;

test("input box preserves the installed SDK's rendering and mouse behavior", { skip: !packageDir }, async (t) => {
  const sdk = await import(pathToFileURL(join(packageDir!, "dist/index.js")).href);
  const tui = await import(pathToFileURL(join(packageDir!, "node_modules/@earendil-works/pi-tui/dist/index.js")).href);
  const theme = await import(pathToFileURL(join(packageDir!, "dist/modes/interactive/theme/theme.js")).href);
  sdk.initTheme("dark", false);
  const { KeybindingsManager } = await import(pathToFileURL(join(packageDir!, "dist/core/keybindings.js")).href);
  const keybindings = new KeybindingsManager({});
  const previousKeybindings = tui.getKeybindings();
  tui.setKeybindings(keybindings);
  const proto = sdk.UserMessageComponent.prototype;
  const originalRender = Object.getOwnPropertyDescriptor(proto, "render")!;
  const marker = Symbol.for("pi.inputBox.userMessageRender");
  const originalMarker = Object.getOwnPropertyDescriptor(proto, marker);
  const globals = ["__piInputBox", "__piCacheTimerAt", "__piCacheDisplayTimer", "__piWorkingTimer", "__piAgentMode", "__piAutoHandoff"];
  const saved = globals.map((key) => Object.getOwnPropertyDescriptor(globalThis, key));
  let emit: (name: string) => Promise<void> = async () => {};
  t.after(async () => {
    await emit("session_shutdown");
    Object.defineProperty(proto, "render", originalRender);
    if (originalMarker) Object.defineProperty(proto, marker, originalMarker); else delete proto[marker];
    globals.forEach((key, i) => {
      if (saved[i]) Object.defineProperty(globalThis, key, saved[i]!);
      else delete (globalThis as any)[key];
    });
    tui.setKeybindings(previousKeybindings);
  });

  const { loadExtensions } = await import(pathToFileURL(join(packageDir!, "dist/core/extensions/loader.js")).href);
  const loaded = await loadExtensions([fileURLToPath(new URL("./input-box.ts", import.meta.url))], fileURLToPath(new URL(".", import.meta.url)));
  assert.deepEqual(loaded.errors, []);
  loaded.runtime.getThinkingLevel = () => "high";
  const terminal = { terminal: { rows: 40, columns: 80 }, requestRender() {} };
  let editor: any;
  let contextPercent: number | null = 10;
  const ctx = {
    sessionManager: { getSessionId: () => "test" },
    hasUI: true, mode: "tui", isIdle: () => true, model: { provider: "openai-codex", id: "test" },
    getContextUsage: () => ({ percent: contextPercent }),
    ui: {
      setWidget() {}, setWorkingIndicator() {}, theme: { fg: (_: string, s: string) => s },
      setEditorComponent(factory: Function) { editor = factory(terminal, theme.getEditorTheme(), keybindings); },
    },
  };
  emit = async (name) => {
    for (const handler of loaded.extensions[0].handlers.get(name) ?? []) await handler({}, ctx);
  };
  (globalThis as any).__piAgentMode = { label: "BASH", rgb: [224, 108, 117], style: (s: string) => s };
  await emit("session_start");
  const fits = (lines: string[], width: number) => {
    for (const line of lines) assert(tui.visibleWidth(line) <= width, `width ${width}: ${JSON.stringify(line)}`);
  };
  const mouse = (type: string, x: number, y: number, width = 80) => editor.handleMouse({
    type, button: "left", x, y, screenX: x, screenY: y, width, height: editor.render(width).length,
    shift: false, alt: false, ctrl: false,
  });

  await t.test("all rows fit narrow and wide terminals; Markdown and OSC markers survive", () => {
    // Force a visible bold style even when the test runner has no TTY.
    const markdownTheme = { ...theme.getMarkdownTheme(), bold: (text: string) => `\x1b[1m${text}\x1b[22m` };
    for (const width of [11, 12, 17, 24, 40, 80]) {
      editor.setText("한글 wide text\nsecond line");
      fits(editor.render(width), width);
      const message = new sdk.UserMessageComponent("**bold**\n\n`code`\n\n[link](https://example.com)", markdownTheme, 0);
      const lines = message.render(width);
      fits(lines, width);
      const raw = lines.join("\n");
      for (const zone of ["A", "B", "C"]) assert.equal(raw.split(`\x1b]133;${zone}\x07`).length - 1, 1);
      if (width >= 40) {
        assert(!tui.stripTerminalSequences(raw).includes("**bold**"));
        assert(raw.includes("\x1b[1m"), "Markdown bold must be styled");
      }
    }
  });

  await t.test("user messages retain original background and padding with unnamed borders", () => {
    const samples = [
      "아스트라", "first\n\nlast", "\n\nfirst\n\nlast\n\n", "**bold**\n\n`code`",
      "```text\nfirst\n\nlast\n```", "1. first\n2. last", "> quote", "", "   ",
    ];
    for (const appearance of ["dark", "light"]) {
      sdk.initTheme(appearance, false);
      for (const width of [12, 24, 80]) {
        for (const outputPad of [0, 2]) {
          for (const text of samples) {
            const message = new sdk.UserMessageComponent(text, undefined, outputPad);
            const original: string[] = originalRender.value.call(message, width - 1);
            const lines: string[] = message.render(width);
            const plain = lines.map((line) => tui.stripTerminalSequences(line));
            fits(lines, width);
            assert.equal(plain[0], "─".repeat(width));
            assert.equal(plain.at(-1), "─".repeat(width));
            assert.deepEqual(plain.slice(1, -1).map((line) => line.trimEnd()),
              original.map((line) => tui.stripTerminalSequences(line).trimEnd()));
            for (const line of lines.slice(1, -1)) {
              assert(line.startsWith("\x1b[48;2;238;238;238m"), "original gray background is restored");
              assert(line.endsWith("\x1b[0m"), "styles do not escape the message row");
            }
            assert(!/\x1b\[48[;:]/.test(lines[0] + lines.at(-1)), "borders have no background");
            const markers = /\x1b\]133;[ABC]\x07/g;
            assert.deepEqual(lines.join("\n").match(markers), original.join("\n").match(markers));
            assert.deepEqual(message.render(width), lines, "repeated renders must not mutate cached content");
            if (text === "아스트라" && width - 1 - 2 * outputPad >= tui.visibleWidth(text)) {
              assert.equal(lines.length, 5);
              assert.equal(plain[1].trim(), "");
              assert.equal(plain[2].trimEnd(), " ".repeat(outputPad) + text);
              assert.equal(plain[3].trim(), "");
            }
          }
        }
      }
    }
    sdk.initTheme("dark", false);
  });

  await t.test("prompt keeps original text styles with thin borders and no background tint", () => {
    for (const appearance of ["dark", "light"]) {
      sdk.initTheme(appearance, false);
      for (const [label, rgb] of [["PLAN", [97, 175, 239]], ["SPEC", [198, 120, 221]], ["BASH", [224, 108, 117]]] as const) {
        const border = `\x1b[38;2;${rgb.join(";")}m`;
        const modeStyle = (s: string) => `\x1b[1;38;2;${rgb.join(";")}m${s}\x1b[0m`;
        (globalThis as any).__piAgentMode = { label, rgb, style: modeStyle };
        (globalThis as any).__piAutoHandoff = { enabled: true };
        (globalThis as any).__piCacheTimerAt = Date.now();
        ctx.model.provider = "anthropic";
        for (const handler of loaded.extensions[0].handlers.get("model_select") ?? []) handler({ model: ctx.model }, ctx);
        loaded.runtime.getThinkingLevel = () => "high";
        editor.focused = true;
        editor.setText("한글 input");
        const lines = editor.render(100);
        fits(lines, 100);
        assert(lines[0].startsWith(border + "── "));
        assert(lines[0].includes(modeStyle(label)));
        assert(tui.stripTerminalSequences(lines[0]).startsWith(`── ${label} ── `), "one space on each side of the label");
        assert(lines[0].includes(border + "⣀\u2800"));
        assert(lines[0].includes("\x1b[1m" + border + "10%"));
        assert(lines[0].includes(border + "█".repeat(20)), "fresh cache timer is a full bar in the mode color");
        assert.match(lines[0], new RegExp(`\x1b\\[1m\x1b\\[38;2;${rgb.join(";")}m[\\d:]+\x1b\\[39m\x1b\\[22m \x1b`), "timer digits are bold in the mode color");
        (globalThis as any).__piCacheTimerAt = 0; // long expired
        const expired = editor.render(100)[0];
        assert(expired.includes(border + "⣿".repeat(20)), "expired timer is an empty braille bar in the mode color");
        assert(tui.stripTerminalSequences(expired).includes("0:00 " + "⣿".repeat(20)));
        const meta = lines.at(-2)!;
        assert(meta.includes("\x1b[1mtest\x1b[22m"));
        assert(meta.includes("\x1b[2manthropic\x1b[22m"));
        assert(meta.includes("\x1b[1m\x1b[38;2;190;140;0mhigh"), "effort name keeps bold yellow");
        assert(meta.includes("\x1b[38;2;190;140;0m◆◆ \x1b[39m\x1b[1m"), "effort marks are not bold");
        for (const line of lines.slice(1, -1)) {
          assert(!/\x1b\[48[;:]/.test(line), "no input background tint");
          assert(!line.includes("\x1b[38;2;128;128;128;49m"), "no gray override");
        }
        assert(lines[0].endsWith(border + " \x1b[1mauto-handoff\x1b[22m ──\x1b[39m"), "auto-handoff sits bold at the top right");
        assert(isWave(tui.stripTerminalSequences(lines.at(-1)!), 100), "bottom border is the braille wave");
        assert(lines.at(-1)!.startsWith(border), "wave uses the mode color");
        assert(!tui.stripTerminalSequences(lines.join("")).includes("━"));
      }
    }
    sdk.initTheme("dark", false);
    ctx.model.provider = "openai-codex";
    loaded.runtime.getThinkingLevel = () => "high";
  });

  await t.test("bottom wave flows on the real animation timer", async () => {
    const before = tui.stripTerminalSequences(editor.render(80).at(-1));
    await new Promise((done) => setTimeout(done, 350));
    const after = tui.stripTerminalSequences(editor.render(80).at(-1));
    assert.notEqual(after, before, "wave moved after a few 100 ms ticks");
    assert(isWave(after, 80));
  });

  await t.test("typing sends a pulse in from the left edge of the idle wave", async () => {
    const edge = (line: string) => [...line].some((c) => (c.charCodeAt(0) - 0x2800) & 0xC9);
    const bottom = () => tui.stripTerminalSequences(editor.render(80).at(-1));
    assert(!edge(bottom()), "idle wave stays in the middle rows");
    editor.focused = true;
    editor.handleInput("x");
    let reacted = false;
    for (let i = 0; i < 15 && !reacted; i++) {
      await new Promise((done) => setTimeout(done, 100));
      reacted = edge(bottom());
    }
    assert(reacted, "the pulse lifts the wave into the outer rows");
    editor.setText("");
  });

  await t.test("typing and waiting leave the prompt body and padding undecorated", (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: 10_000 });
    t.after(() => { editor.setText(""); t.mock.timers.reset(); });
    editor.focused = true;
    editor.setText("before");
    for (const input of ["한", "a", "\x1b[200~first\nlast\x1b[201~"]) {
      editor.handleInput(input);
      for (const elapsed of [0, 300, 1500]) {
        t.mock.timers.tick(elapsed);
        for (const width of [12, 24, 80]) {
          const lines = editor.render(width);
          fits(lines, width);
          const area = lines.slice(1, 3 + editor.renderedVisibleLineCount);
          assert(!area.some((line: string) => /\x1b\[48[;:]/.test(line)), "no input highlight or ripple");
          assert.equal(lines.join("").split(tui.CURSOR_MARKER).length - 1, 1);
        }
      }
    }
  });

  await t.test("top context gauge matches the footer gauge and keeps the percent", () => {
    for (const percent of [0, 12.49, 12.5, 25, 37.5, 50, 62.5, 75, 87.5, 100, null]) {
      contextPercent = percent;
      const icon = gauge(percent ?? 0);
      const rgb = (globalThis as any).__piAgentMode.rgb;
      const top = editor.render(100)[0];
      assert(top.includes(fg(rgb, icon) + " "));
      if (percent != null) assert(top.includes("\x1b[1m" + fg(rgb, `${Math.round(percent)}%`)));
      assert(tui.stripTerminalSequences(top).includes(`${icon} ${percent == null ? "?" : Math.round(percent) + "%"}`));
      assert(!top.includes("ctx"));
      for (const width of [12, 17, 24, 40, 80]) fits(editor.render(width), width);
    }
    contextPercent = 10;
  });

  await t.test("subscription label follows effort, keeps exact syntax, and hides as a unit when narrow", async () => {
    ctx.model.provider = "anthropic";
    const now = Date.now();
    for (const handler of loaded.extensions[0].handlers.get("after_provider_response") ?? []) {
      await handler({ status: 200, headers: {
        "anthropic-ratelimit-unified-7d-utilization": "0.67",
        "anthropic-ratelimit-unified-7d-reset": String((now + 7 * 86400_000 * 0.4) / 1000),
        "anthropic-ratelimit-unified-5h-utilization": "1",
        "anthropic-ratelimit-unified-5h-reset": String((now + 60_000) / 1000),
      } }, ctx);
    }
    const wide = editor.render(100);
    assert(tui.stripTerminalSequences(wide.at(-2)).includes("high  W-7%p 5h 100%"));
    assert(wide.at(-2).includes(fg([220, 0, 0], "100%")));
    for (const width of [12, 24, 40, 80, 100]) fits(editor.render(width), width);
    assert(!tui.stripTerminalSequences(editor.render(24).at(-2)).includes("W-"));
    ctx.model.provider = "openai-codex";
    assert(!tui.stripTerminalSequences(editor.render(100).at(-2)).includes("5h"));
  });

  await t.test("configured thinking cycle bypasses the noisy built-in handler", () => {
    let level = "high";
    let noisyCalls = 0;
    (ctx.model as any).reasoning = true;
    loaded.runtime.getThinkingLevel = () => level;
    loaded.runtime.setThinkingLevel = (value: string) => { level = value; };
    editor.onAction("app.thinking.cycle", () => noisyCalls++);
    // This test KeybindingsManager uses the default Shift+Tab binding.
    editor.handleInput("\x1b[Z");
    assert.equal(level, "off");
    assert.equal(noisyCalls, 0);
    editor.handleInput("\x1b[Z");
    assert.equal(level, "minimal");
    delete (ctx.model as any).reasoning;
    loaded.runtime.getThinkingLevel = () => "high";
  });

  await t.test("registered Markdown transformers still run", () => {
    const message = new sdk.UserMessageComponent("before", undefined, 0, [
      (text: string, context: any) => {
        assert.equal(context.messageType, "user");
        return text.replace("before", "**TRANSFORMED**");
      },
    ]);
    const rendered = tui.stripTerminalSequences(message.render(80).join("\n"));
    assert(rendered.includes("TRANSFORMED"));
    assert(!rendered.includes("before"));
    assert(!rendered.includes("**TRANSFORMED**"));
  });

  await t.test("body clicks map to the displayed line, decorations do not edit", () => {
    editor.setText("alpha\nbravo\n한글");
    editor.render(80);
    mouse("click", 2, 2);
    assert.deepEqual(editor.getCursor(), { line: 0, col: 2 });
    mouse("click", 3, 3);
    assert.deepEqual(editor.getCursor(), { line: 1, col: 3 });
    mouse("click", 2, 4);
    assert.deepEqual(editor.getCursor(), { line: 2, col: 1 });
    for (const y of [0, 1, 5, 6, 7]) {
      mouse("click", 0, y);
      assert.deepEqual(editor.getCursor(), { line: 2, col: 1 });
    }
    assert.equal(mouse("drag", 2, 2), undefined);
    editor.setText("abc");
    editor.render(11);
    mouse("click", 1, 1, 11);
    assert.deepEqual(editor.getCursor(), { line: 0, col: 1 });
  });

  await t.test("wrapped and scrolled body uses the base editor's visual rows", () => {
    const plain = new sdk.CustomEditor(terminal, theme.getEditorTheme(), keybindings, { paddingX: 0 });
    const value = Array.from({ length: 20 }, (_, i) => `row${i} 한글 abcdefghijklmnop`).join("\n");
    for (const width of [12, 24, 80]) {
      editor.setText(value); plain.setText(value);
      editor.render(width); plain.render(width - 1);
      const rows = (plain as any).renderedVisibleLineCount;
      for (const y of [1, rows]) {
        mouse("click", 2, y + 1, width);
        plain.handleMouse({ type: "click", button: "left", x: 2, y, width: width - 1 });
        assert.deepEqual(editor.getCursor(), plain.getCursor());
      }
    }
  });

  await t.test("autocomplete fits and mouse clicks select the displayed item", async () => {
    editor.setAutocompleteProvider(new tui.CombinedAutocompleteProvider([
      { name: "alpha", description: "first" }, { name: "beta", description: "second" },
    ], process.cwd()));
    for (const width of [12, 24, 80]) {
      editor.setText("");
      editor.handleInput("/");
      await editor.autocompleteRequestTask;
      const lines = editor.render(width);
      fits(lines, width);
      assert(editor.renderedAutocompleteHeight >= 2);
      const y = editor.renderedVisibleLineCount + 5 + 1;
      mouse("press", 2, y, width);
      mouse("click", 2, y, width);
      assert.equal(editor.getText().trim(), "/beta");
    }
  });
});
