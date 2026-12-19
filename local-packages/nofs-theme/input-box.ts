import { CustomEditor, type ExtensionAPI, type ExtensionContext, getAgentDir, UserMessageComponent } from "@earendil-works/pi-coding-agent";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { type TuiMouseEvent, type TuiMouseEventResult, stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	addPulse, bold, COMPACT_WIDTH, createWave, dim, fg, formatRemaining, FRAME_MS, gauge, type RGB,
	setAnimationEnabled, snapWave, spinnerFrames, stepWave, thinkingLabel, timerBar, waveLine,
} from "./colors.ts";
import { createSubscriptionUsage } from "./subscription-usage.ts";

// Input box and chat user-message box: horizontal rules only (no side borders, so copied text stays clean).
//   ── PLAN ── ⣀⠀ 11% ── 4:32 ███░░ ────────── auto-handoff ──
//   (empty row, input text, empty row)
//   claude-opus-4  anthropic  high  W+18%p 5h 19%
//   ⠒⠊⠉⠉⠑⠒⠤⢄⣀⣀⡠⠤⠒⠊⠉⠉⠑⠒⠤⢄⣀⣀⡠⠤  (animated braille wave; a plain ─ line with /animation off)
// Borders take the agent mode color (globalThis.__piAgentMode from nofs-agent-modes); no background tint inside.
// Chat user messages: black rules above and below, light gray background, no user name.

const LINE = "─";
const MSG_BG = "\x1b[48;2;238;238;238m";
const ORIG = Symbol.for("pi.inputBox.userMessageRender");
type Mode = { label: string; rgb: RGB; style: (s: string) => string };
type EditorStatus = Parameters<CustomEditor["setWorkingStatusIndicator"]>[0];

// Cache timer settings from config.json; missing or broken values fall back to the defaults.
function loadTimerConfig() {
	let c: any;
	try { c = JSON.parse(readFileSync(new URL("./config.json", import.meta.url), "utf8")); } catch {}
	const seconds = Number(c?.cacheTimerSeconds), width = Number(c?.cacheTimerWidth);
	return { seconds: seconds > 0 ? seconds : 300, width: width >= 2 ? Math.floor(width) : 20 };
}

// /pua is enabled by default and saved across pi runs.
const stateFile = () => join(getAgentDir(), "nofs-theme-state.json");
function readPua(): boolean {
	try { return JSON.parse(readFileSync(stateFile(), "utf8")).pua !== false; } catch { return true; }
}

// One box row: content truncated to `inner` cells plus right padding to inner + 1.
// With a background, it is re-applied after every reset inside the content.
function boxRow(text: string, inner: number, bg = ""): string {
	const fitted = truncateToWidth(text, inner, "");
	const pad = " ".repeat(Math.max(0, inner + 1 - visibleWidth(fitted)));
	return bg ? `${bg}${fitted.replace(/\x1b\[(0|49)?m/g, (m) => m + bg)}${pad}\x1b[0m` : fitted + pad;
}

// Wraps UserMessageComponent.render once, reusing the host's Markdown, transformers, padding and OSC 133 markers.
function installUserMessageBox(): void {
	const proto = UserMessageComponent.prototype as any;
	const original = (proto[ORIG] ??= proto.render);
	proto.render = function (width: number) {
		if (typeof width !== "number" || width < 12) return original.call(this, width);
		try {
			const border = `\x1b[30m${LINE.repeat(width)}\x1b[39m`;
			return [border, ...original.call(this, width - 1).map((line: string) => boxRow(line, width - 1, MSG_BG)), border];
		} catch {
			return original.call(this, width);
		}
	};
}

// Pi owns the loader and its timer. Only the current status needs a widget above the editor.
function setStatusWidget(pi: ExtensionAPI, ctx: ExtensionContext, status: EditorStatus) {
	if (!status) return ctx.ui.setWidget("nofs-status", undefined);
	const spinnerColor = status.kind === "retry" ? "warning" : status.kind === "branchSummary" ? "muted" : undefined;
	let applied: string[] | undefined;
	ctx.ui.setWidget("nofs-status", (_tui, theme) => ({
		invalidate() { applied = undefined; },
		render(width) {
			const frames = spinnerFrames(width);
			if (frames !== applied) { // setIndicator restarts the animation
				applied = frames;
				const colored = spinnerColor ? frames.map((s) => theme.fg(spinnerColor, s)) : frames;
				status.setIndicator({ frames: colored, intervalMs: 100 });
			}
			// Move Pi's leading gap below the message; the widget container already adds one above.
			const rows = status.render(width).slice(1);
			if (spinnerColor) return rows.concat("");
			const level = pi.getThinkingLevel();
			return rows.map((row) => truncateToWidth(thinkingLabel(level, stripTerminalSequences(row).trimEnd()), width, "")).concat("");
		},
	}));
}

export default function (pi: ExtensionAPI) {
	const g = globalThis as any;
	const requestRender = () => g.__piInputBox?.requestRender?.();
	installUserMessageBox();
	let animation = true; // /animation preference, unchanged by resizing
	let narrow = false;
	const animating = () => animation && !narrow;
	let agentBusy = false; // the bottom wave grows and speeds up while the agent works
	let provider: string | undefined;
	let subscription = createSubscriptionUsage();
	let usageContext: ExtensionContext | undefined;
	let restartDisplayTimer: (() => void) | undefined;
	const showCacheTimer = () => !!provider && provider !== "openai" && !provider.startsWith("openai-");

	let wave = createWave();
	pi.on("agent_start", () => {
		if (animating()) snapWave(wave); // the wave snaps flat, then restarts from the left
		agentBusy = true;
	});
	pi.on("agent_settled", () => { agentBusy = false; });
	pi.events.on("usage:changed:v1", (event: any) => {
		const sm = usageContext?.sessionManager;
		if (sm && event?.session === sm && event.sessionId === sm.getSessionId() &&
			event.providerId === "openai-codex" && event.reason === "invalidated") {
			subscription.invalidateCodex();
			requestRender();
		}
	});
	pi.on("after_provider_response", (event, ctx) => {
		if (ctx.model?.provider !== "anthropic") return;
		subscription.observe(event.headers);
		requestRender();
	});
	pi.on("model_select", (event) => {
		subscription.clear();
		provider = event.model.provider;
		requestRender();
	});
	pi.on("message_end", (event) => {
		if ((event.message as any)?.role === "assistant") g.__piCacheTimerAt = Date.now();
	});
	pi.on("session_shutdown", () => {
		subscription.clear();
		usageContext = undefined;
		agentBusy = false;
		restartDisplayTimer = undefined;
		g.__piInputBox = undefined;
		clearInterval(g.__piCacheDisplayTimer);
		g.__piCacheDisplayTimer = undefined;
	});

	// `/name [on|off]`: no argument toggles; `apply` receives the new value (undefined = toggle) and returns the notice.
	function toggleCommand(name: string, description: string, apply: (value?: boolean) => string) {
		pi.registerCommand(name, {
			description,
			handler: async (args, ctx) => {
				const value = args.trim().toLowerCase();
				if (value && value !== "on" && value !== "off") ctx.ui.notify(`사용법: /${name} [on|off]`, "warning");
				else ctx.ui.notify(apply(value ? value === "on" : undefined), "info");
			},
		});
	}
	toggleCommand("animation", "Toggle name/max effort and input wave animation: /animation [on|off] (session only)", (value) => {
		animation = value ?? !animation;
		if (!narrow) restartDisplayTimer?.();
		requestRender();
		return `애니메이션(무지개, 물결) ${animation ? "켜짐" : "꺼짐"} (현재 세션)`;
	});
	// Switch all custom glyphs together; saved for the next pi run.
	g.__piPua = readPua();
	toggleCommand("pua", "Toggle PUA glyphs for the wave, spinner and context meter: /pua [on|off] (saved across pi runs)", (value) => {
		g.__piPua = value ?? !g.__piPua;
		let saved = "";
		try { writeFileSync(stateFile(), JSON.stringify({ pua: g.__piPua }) + "\n"); } catch { saved = " (저장 실패: 현재 실행 동안만)"; }
		requestRender();
		return `PUA 글리프 ${g.__piPua ? "켜짐 (물결, 스피너, 컨텍스트 미터)" : "꺼짐 (표준 점자)"}${saved}`;
	});

	pi.on("session_start", (_event, ctx: ExtensionContext) => {
		if (!ctx.hasUI) return;
		const shared = { active: true, requestRender: undefined as undefined | (() => void) };
		const timerCfg = loadTimerConfig();
		subscription = createSubscriptionUsage();
		usageContext = ctx;
		provider = ctx.model?.provider;
		g.__piCacheTimerAt = undefined;
		g.__piInputBox = shared;
		// Anthropic with PI_CACHE_RETENTION=long keeps the prompt cache for an hour.
		const ttl = () => (provider === "anthropic" && process.env.PI_CACHE_RETENTION === "long" ? 3600 : timerCfg.seconds) * 1000;
		// Cache time left since the last assistant reply (= last cache refresh); undefined while the timer is hidden.
		const cacheLeft = (now = Date.now()) =>
			showCacheTimer() && g.__piCacheTimerAt !== undefined ? ttl() - (now - g.__piCacheTimerAt) : undefined;

		// One display loop drives the animation, the countdown and the usage refresh. The wave only advances here,
		// by real elapsed time, so extra renders (typing etc.) never speed it up.
		wave = createWave();
		let waveCols = Infinity; // last drawn width in dot columns; pulses past the right edge are dropped
		let lastUsageRender = 0;
		restartDisplayTimer = () => {
			const animate = animating();
			setAnimationEnabled(animate);
			clearInterval(g.__piCacheDisplayTimer);
			let lastStep = Date.now();
			g.__piCacheDisplayTimer = setInterval(() => {
				const now = Date.now();
				// Clamped to 0.2 s so the wave does not jump after the event loop stalls.
				if (animate) stepWave(wave, agentBusy, Math.min(0.2, (now - lastStep) / 1000), waveCols);
				lastStep = now;
				const refreshUsage = now - lastUsageRender >= 5000;
				if (refreshUsage) {
					lastUsageRender = now;
					subscription.refresh(pi, ctx, now);
				}
				if (animate || refreshUsage || (cacheLeft(now) ?? -Infinity) >= -1000) shared.requestRender?.();
			}, animate ? FRAME_MS : 1000);
		};
		restartDisplayTimer();
		ctx.ui.setWidget("agent-mode", undefined); // the mode label lives in the border
		agentBusy = !ctx.isIdle();

		// ── MODE ── <gauge> N% ── m:ss <bar> ──── auto-handoff ──
		// The middle fill keeps at least 2 cells: the cache timer goes first, then auto-handoff.
		function topBorder(width: number, border: (s: string) => string, mode?: Mode): string {
			const usage = ctx.getContextUsage();
			const percent = usage?.percent == null ? dim(border("?")) : bold(border(`${Math.round(usage.percent)}%`));
			const left = border("── ") + (mode ? mode.style(mode.label) : "") + border(" ── ") +
				`${border(gauge(usage?.percent ?? 0, width))} ${percent}${border(" ")}`;
			const room = (s: string) => width - visibleWidth(s) >= 2;
			const handoff = border(` ${bold("auto-handoff")} ──`);
			const right = g.__piAutoHandoff?.enabled && room(left + handoff) ? handoff : "";
			let head = left;
			const remaining = cacheLeft();
			if (remaining !== undefined) {
				const ms = Math.max(0, remaining);
				const timer = `${border("── ")}${bold(border(formatRemaining(ms)))} ${border(timerBar(ms / ttl(), timerCfg.width))}${border(" ")}`;
				if (room(head + timer + right)) head += timer;
			}
			const fill = border(LINE.repeat(Math.max(0, width - visibleWidth(head) - visibleWidth(right))));
			return truncateToWidth(head + fill + right, width, "");
		}

		ctx.ui.setEditorComponent((tui, theme, keybindings) => {
			shared.requestRender = () => tui.requestRender();
			let geometry: { width: number; height: number; bodyRows: number; menuRows: number } | undefined;

			class InputBox extends CustomEditor {
				override setWorkingStatusIndicator(status: EditorStatus) {
					setStatusWidget(pi, ctx, status);
				}

				handleInput(data: string): void {
					// Cycle with the public setter instead of the base handler, which prints a status message.
					const cycle = keybindings.matches(data, "app.thinking.cycle") && ctx.model?.reasoning;
					const levels = cycle ? getSupportedThinkingLevels(ctx.model!) : [];
					if (levels.length) {
						const index = levels.indexOf(pi.getThinkingLevel() as (typeof levels)[number]);
						pi.setThinkingLevel(levels[(index + 1) % levels.length]!);
						shared.requestRender?.();
						return;
					}
					const before = this.getText();
					super.handleInput(data);
					if (animating() && this.getText() !== before) addPulse(wave); // typing sends a pulse along the wave
				}

				// Rows: top border, empty, body..., empty, meta, bottom border, autocomplete...
				handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
					if (!geometry) return super.handleMouse(event);
					const { width, height, bodyRows, menuRows } = geometry, menuStart = bodyRows + 5;
					const y = event.y >= 2 && event.y < 2 + bodyRows ? event.y - 1
						: event.y >= menuStart && event.y < menuStart + menuRows ? event.y - 3 : undefined;
					// Decoration clicks focus the editor; drags remain available for text selection.
					if (y === undefined || event.x >= width) {
						return event.type === "click" && event.button === "left" ? { handled: true, focus: true } : undefined;
					}
					return super.handleMouse({ ...event, y, width, height });
				}

				render(width: number): string[] {
					const nextNarrow = width < COMPACT_WIDTH;
					if (narrow !== nextNarrow) {
						narrow = nextNarrow;
						if (animation) restartDisplayTimer?.();
					}
					if (width < 12) {
						geometry = undefined;
						return super.render(width);
					}
					const inner = width - 1; // content + one right space
					const raw = super.render(inner);
					const bodyRows: number = (this as any).renderedVisibleLineCount ?? Math.max(1, raw.length - 2);
					const below = raw.slice(2 + bodyRows); // autocomplete
					geometry = { width: inner, height: raw.length, bodyRows, menuRows: below.length };
					const mode = g.__piAgentMode as Mode | undefined;
					const border = (s: string) => (mode?.rgb ? fg(mode.rgb, s) : `\x1b[37m${s}\x1b[39m`);
					const row = (text: string) => boxRow(text, inner);

					const model = ctx.model;
					const vendor = model && width > COMPACT_WIDTH ? `  ${dim(model.provider)}` : "";
					let meta = model
						? `${bold(model.name ?? model.id)}${vendor}  ${thinkingLabel(pi.getThinkingLevel())}`
						: dim("no model");
					const usage = subscription.label(model);
					if (usage && visibleWidth(meta) + 2 + visibleWidth(usage) <= inner) meta += `  ${usage}`;
					waveCols = width * 2;
					const bottom = border(animating() ? waveLine(width, wave) : LINE.repeat(width));
					return [topBorder(width, border, mode), row(""), ...raw.slice(1, 1 + bodyRows).map(row), row(""), row(meta), bottom, ...below];
				}
			}

			return new InputBox(tui, theme, keybindings, { paddingX: 0, embedWorkingStatus: true });
		});
	});
}
