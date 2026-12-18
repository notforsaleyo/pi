import {
	CustomEditor,
	type ExtensionAPI,
	type ExtensionContext,
	type KeybindingsManager,
	UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import { readFileSync } from "node:fs";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { createSubscriptionUsage } from "./subscription-usage.ts";
import { type EditorTheme, type TUI, type TuiMouseEvent, type TuiMouseEventResult, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import {
	FRAME_MS,
	setAnimationEnabled,
	bold,
	dim,
	fg,
	formatRemaining,
	gauge,
	type RGB,
	thinkingLabel,
	addPulse,
	createWave,
	stepWave,
	timerBar,
	waveLine,
} from "./colors.ts";

// 입력창 + 채팅 내 메시지 박스 (위아래 가로선만, 좌우 세로선 없음 → 복사할 때 안 끼게)
//   ── PLAN ── ⣀⠀ 11% ── 4:32 ███⣿⣿ ────────── auto-handoff ──
//
//   입력 내용
//
//   claude-opus-4  anthropic  high
//   ⠒⠊⠉⠉⠑⠒⠤⢄⣀⣀⡠⠤⠒⠊⠉⠉⠑⠒⠤⢄⣀⣀⡠⠤⠒⠊⠉⠉⠑⠒⠤⢄⣀⣀⡠⠤⠒⠊⠉⠉⠑⠒⠤⢄⣀⣀⡠⠤  (움직이는 braille 물결, /animation off 면 위와 같은 ─ 선)
// - 위 테두리: 에이전트 모드 라벨(nofs-agent-modes 가 globalThis.__piAgentMode 로 전달) + 컨텍스트 사용률 + 캐시 타이머,
//   오른쪽 끝에는 자동 핸드오프가 켜진 동안만 auto-handoff
// - 테두리는 모드 색, 내부 배경은 터미널 기본 배경 (모드 tint 없음)
// - 채팅의 내 메시지: 검은 가로선 + 옅은 회색 배경, 사용자 이름 없음

const LINE = "─";

// 캐시 타이머 설정 (config.json). 없거나 깨지면 기본값
function loadTimerConfig(): { seconds: number; width: number } {
	const def = { seconds: 300, width: 20 };
	try {
		const c = JSON.parse(readFileSync(new URL("./config.json", import.meta.url), "utf8"));
		const seconds = Number(c.cacheTimerSeconds);
		const width = Number(c.cacheTimerWidth);
		return {
			seconds: seconds > 0 ? seconds : def.seconds,
			width: width >= 2 ? Math.floor(width) : def.width,
		};
	} catch {
		return def;
	}
}

const inputBorder = (rgb?: RGB) => (s: string) => (rgb ? fg(rgb, s) : `\x1b[37m${s}\x1b[39m`);
const MSG_BORDER = (s: string) => `\x1b[30m${s}\x1b[39m`; // 터미널 테마 black
const MSG_BG = "\x1b[48;2;238;238;238m"; // 옅은 회색 배경

// 박스 한 줄: 배경만 칠함. 오른쪽 공백은 줄 끝이라 복사할 때 보통 잘림. 중간에 리셋이 나와도 배경을 다시 칠함
function boxRow(text: string, inner: number, bg: string): string {
	const fitted = truncateToWidth(text, inner, "");
	const pad = " ".repeat(Math.max(0, inner + 1 - visibleWidth(fitted)));
	return bg ? `${bg}${fitted.replace(/\x1b\[(0|49)?m/g, (m) => m + bg)}${pad}\x1b[0m` : `${fitted}${pad}`;
}

// ── 채팅 내 메시지 박스 (UserMessageComponent.render 를 감쌈, 실패하면 원래 모양) ──
const ORIG = Symbol.for("pi.inputBox.userMessageRender");

function renderUserMessage(inst: UserMessageComponent, width: number, original: (width: number) => string[]): string[] {
	const inner = width - 1;
	// Reuse the host's Markdown, transformers, padding and shell-integration markers.
	const lines = original.call(inst, inner);
	const border = MSG_BORDER(LINE.repeat(width));
	return [border, ...lines.map((line) => boxRow(line, inner, MSG_BG)), border];
}

function installUserMessageBox(): void {
	const proto = UserMessageComponent.prototype as any;
	if (!proto[ORIG]) proto[ORIG] = proto.render;
	const original = proto[ORIG];
	proto.render = function (width: number) {
		if (typeof width !== "number" || width < 12) return original.call(this, width);
		try {
			return renderUserMessage(this, width, original);
		} catch {
			return original.call(this, width);
		}
	};
}

export default function (pi: ExtensionAPI) {
	const g = globalThis as any;
	installUserMessageBox();
	let animation = true;
	let showCacheTimer = true;
	let currentProvider: string | undefined;
	let subscription = createSubscriptionUsage();
	let usageContext: ExtensionContext | undefined;
	pi.events.on("usage:changed:v1", (value) => {
		const event = value as { session?: unknown; sessionId?: string; providerId?: string; reason?: string } | null;
		if (usageContext && event?.providerId === "openai-codex" && event.reason === "invalidated" &&
			event.session === usageContext.sessionManager && event.sessionId === usageContext.sessionManager.getSessionId()) {
			subscription.invalidateCodex();
			g.__piInputBox?.requestRender?.();
		}
	});
	pi.on("after_provider_response", (event, ctx) => {
		if (ctx.model?.provider !== "anthropic") return;
		subscription.observe(event.headers);
		g.__piInputBox?.requestRender?.();
	});
	// Anthropic + PI_CACHE_RETENTION=long 이면 1시간, 아니면 config 값
	const ttlSeconds = (base: number) =>
		currentProvider === "anthropic" && process.env.PI_CACHE_RETENTION === "long" ? 3600 : base;
	let restartDisplayTimer: (() => void) | undefined;
	setAnimationEnabled(animation);

	let workingFrame = "";
	function stopWorkingIndicator(): void {
		if (g.__piWorkingTimer) clearInterval(g.__piWorkingTimer);
		g.__piWorkingTimer = undefined;
	}
	function startWorkingIndicator(ctx: ExtensionContext): void {
		stopWorkingIndicator();
		if (!ctx.hasUI) return;
		const update = () => {
			const choices = [..."▤▥▦▧▨▩"].filter((frame) => frame !== workingFrame);
			workingFrame = choices[Math.floor(Math.random() * choices.length)]!;
			ctx.ui.setWorkingIndicator({ frames: [ctx.ui.theme.fg("muted", `${workingFrame} `)] });
		};
		update();
		g.__piWorkingTimer = setInterval(update, 180);
	}
	// 에이전트가 일하는 동안 하단 물결이 커지고 빨라진다.
	let agentBusy = false;
	pi.on("agent_start", (_event, ctx) => {
		agentBusy = true;
		startWorkingIndicator(ctx);
	});
	pi.on("agent_settled", () => {
		agentBusy = false;
		stopWorkingIndicator();
	});

	pi.registerCommand("animation", {
		description: "Toggle name/max effort and input wave animation: /animation [on|off] (session only)",
		handler: async (args, ctx) => {
			const value = args.trim().toLowerCase();
			if (value && value !== "on" && value !== "off") {
				ctx.ui.notify("사용법: /animation [on|off]", "warning");
				return;
			}
			animation = value ? value === "on" : !animation;
			setAnimationEnabled(animation);
			restartDisplayTimer?.();
			g.__piInputBox?.requestRender?.();
			ctx.ui.notify(`애니메이션(무지개, 물결) ${animation ? "켜짐" : "꺼짐"} (현재 세션)`, "info");
		},
	});

	// 폰트의 PUA 사본(U+F000~F0FF)과 표준 braille(U+2800~28FF) 사이를 /reload 없이 전환. pi 가 끝날 때까지 유지
	pi.registerCommand("braille", {
		description: "Switch braille glyphs: /braille [pua|std] (pua = font copies at U+F000; kept until pi exits)",
		handler: async (args, ctx) => {
			const value = args.trim().toLowerCase();
			if (value && value !== "pua" && value !== "std") {
				ctx.ui.notify("사용법: /braille [pua|std]", "warning");
				return;
			}
			g.__piBraillePua = value ? value === "pua" : !g.__piBraillePua;
			g.__piInputBox?.requestRender?.();
			ctx.ui.notify(`braille 글리프: ${g.__piBraillePua ? "PUA (U+F000~F0FF)" : "표준 (U+2800~28FF)"}`, "info");
		},
	});

	const supportsCacheTimer = (provider?: string) =>
		!!provider && provider !== "openai" && !provider.startsWith("openai-");
	pi.on("model_select", (event) => {
		subscription.clear();
		showCacheTimer = supportsCacheTimer(event.model.provider);
		currentProvider = event.model.provider;
		g.__piInputBox?.requestRender?.();
	});

	pi.on("message_end", (event) => {
		if ((event.message as any)?.role === "assistant") g.__piCacheTimerAt = Date.now();
	});

	pi.on("session_shutdown", () => {
		subscription.clear();
		usageContext = undefined;
		stopWorkingIndicator();
		restartDisplayTimer = undefined;
		g.__piInputBox = undefined;
		if (g.__piCacheDisplayTimer) clearInterval(g.__piCacheDisplayTimer);
		g.__piCacheDisplayTimer = undefined;
	});

	pi.on("session_start", (_event, ctx: ExtensionContext) => {
		if (!ctx.hasUI) return;
		const shared = { active: true, requestRender: undefined as undefined | (() => void) };
		subscription = createSubscriptionUsage();
		usageContext = ctx;
		let lastUsageRender = 0;
		const timerCfg = loadTimerConfig();
		g.__piCacheTimerAt = undefined;
		g.__piInputBox = shared;
		showCacheTimer = supportsCacheTimer(ctx.model?.provider);
		currentProvider = ctx.model?.provider;
		// 애니메이션과 카운트다운이 하나의 갱신 루프를 공유한다.
		// 물결은 이 루프에서만 흐른 시간(deltatime)만큼 전진한다. 입력 등 다른 이유로 다시 그려져도 빨라지지 않는다.
		const wave = createWave();
		let waveCols = Infinity; // 마지막으로 그린 폭(점 열). 오른쪽 끝을 지난 타이핑 파동을 지우는 데 쓴다
		agentBusy = !ctx.isIdle();
		restartDisplayTimer = () => {
			if (g.__piCacheDisplayTimer) clearInterval(g.__piCacheDisplayTimer);
			let lastStep = Date.now();
			g.__piCacheDisplayTimer = setInterval(() => {
				const now = Date.now();
				// 실제 흐른 시간만큼 움직인다. 이벤트 루프가 오래 멈춘 뒤에도 한꺼번에 튀지 않게 0.2초로 자른다.
				if (animation) stepWave(wave, agentBusy, Math.min(0.2, (now - lastStep) / 1000), waveCols);
				lastStep = now;
				const lastAssistantAt: number | undefined = g.__piCacheTimerAt;
				const refreshUsage = now - lastUsageRender >= 5000;
				if (refreshUsage) {
					lastUsageRender = now;
					subscription.refresh(pi, ctx, now);
				}
				if (animation || refreshUsage || (showCacheTimer && lastAssistantAt !== undefined &&
					now - lastAssistantAt <= ttlSeconds(timerCfg.seconds) * 1000 + 1000)) {
					shared.requestRender?.();
				}
			}, animation ? FRAME_MS : 1000);
		};
		restartDisplayTimer();
		ctx.ui.setWidget("agent-mode", undefined); // 모드 라벨은 테두리에 표시
		stopWorkingIndicator();
		ctx.ui.setWorkingIndicator({ frames: [ctx.ui.theme.fg("muted", "▤ ")] });
		if (!ctx.isIdle()) startWorkingIndicator(ctx);

		class InputBox extends CustomEditor {
			private appKeys: KeybindingsManager;
			private mouseGeometry: { width: number; height: number; bodyRows: number; menuRows: number } | undefined;

			constructor(tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager) {
				super(tui, theme, keybindings, { paddingX: 0 });
				this.appKeys = keybindings;
				shared.requestRender = () => tui.requestRender();
			}

			handleInput(data: string): void {
				if (this.appKeys.matches(data, "app.thinking.cycle") && ctx.model?.reasoning) {
					const levels = getSupportedThinkingLevels(ctx.model);
					if (levels.length) {
						const index = levels.indexOf(pi.getThinkingLevel() as (typeof levels)[number]);
						pi.setThinkingLevel(levels[(index + 1) % levels.length]!);
						shared.requestRender?.();
						return;
					}
				}
				const before = this.getText();
				super.handleInput(data);
				// 타이핑으로 내용이 바뀌면 하단 물결에 왼쪽 끝에서 파동을 하나 보낸다.
				if (animation && this.getText() !== before) addPulse(wave);
			}

			private contextLabel(border: (s: string) => string): string {
				const usage = ctx.getContextUsage();
				const icon = gauge(usage?.percent ?? 0);
				const prefix = `${border(icon)} `;
				if (usage?.percent == null) return prefix + dim(border("?"));
				return prefix + bold(border(`${Math.round(usage.percent)}%`));
			}

			// 캐시 타이머 구간: 3:56 ████⣿⣿⣿⣿  (구분 문자 없이 공백 1칸, 숫자와 막대 모두 모드 색)
			private cacheTimer(border: (s: string) => string): string {
				if (!showCacheTimer) return "";
				const parts: string[] = [];
				const lastAssistantAt: number | undefined = g.__piCacheTimerAt; // 마지막 어시스턴트 응답 시각 = 프롬프트 캐시 갱신 시점
				if (lastAssistantAt !== undefined) {
					const ttl = ttlSeconds(timerCfg.seconds) * 1000;
					const left = Math.max(0, ttl - (Date.now() - lastAssistantAt));
					parts.push(bold(border(formatRemaining(left))));
					parts.push(border(timerBar(left / ttl, timerCfg.width)));
				}
				return parts.join(" ");
			}

			handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
				const geometry = this.mouseGeometry;
				if (!geometry) return super.handleMouse(event);
				let y: number | undefined;
				if (event.y >= 2 && event.y < 2 + geometry.bodyRows) y = event.y - 1;
				const menuStart = geometry.bodyRows + 5;
				if (event.y >= menuStart && event.y < menuStart + geometry.menuRows) y = event.y - 3;
				// Decoration clicks focus the editor; drags remain available for text selection.
				if (y === undefined || event.x >= geometry.width) {
					return event.type === "click" && event.button === "left" ? { handled: true, focus: true } : undefined;
				}
				return super.handleMouse({ ...event, y, width: geometry.width, height: geometry.height });
			}

			render(width: number): string[] {
				if (width < 12) {
					this.mouseGeometry = undefined;
					return super.render(width);
				}
				const inner = width - 1; // 내용 + 오른쪽 공백 1칸
				const raw = super.render(inner);
				const visibleCount: number = (this as any).renderedVisibleLineCount ?? Math.max(1, raw.length - 2);
				const content = raw.slice(1, 1 + visibleCount);
				const below = raw.slice(2 + visibleCount); // 자동완성 목록
				this.mouseGeometry = { width: inner, height: raw.length, bodyRows: visibleCount, menuRows: below.length };

				const mode = g.__piAgentMode as
					| { label: string; rgb: RGB; style: (s: string) => string }
					| undefined;
				const border = inputBorder(mode?.rgb);
				const row = (text: string) => boxRow(text, inner, "");

				// 위 테두리: ── [MODE] ── [context gauge] N% ────────
				const modeLabel = mode ? mode.style(mode.label) : ""; // 모드 색 볼드 글자만 (배경 없음)
				const left = `${border(`${LINE}${LINE} `)}${modeLabel}${border(` ${LINE}${LINE} `)}${this.contextLabel(border)}${border(" ")}`;
				// 오른쪽 끝: ── auto-handoff ── (자동 핸드오프가 켜진 동안만, 볼드).
				// 캐시 타이머는 공간이 충분할 때만: ── PLAN ── ⣀⠀ 11% ── 4:32 ███⣿⣿ ────
				// 가운데 선이 2칸 이상 남아야 하며, 모자라면 타이머부터 빼고 그다음 auto-handoff 를 뺀다.
				const room = (s: string) => width - visibleWidth(s) >= 2;
				const handoff = border(` ${bold("auto-handoff")} ${LINE}${LINE}`);
				const right = g.__piAutoHandoff?.enabled && room(left + handoff) ? handoff : "";
				let head = left;
				const timer = this.cacheTimer(border);
				if (timer) {
					const timerPart = `${border(`${LINE}${LINE} `)}${timer}${border(" ")}`;
					if (room(left + timerPart + right)) head = left + timerPart;
				}
				const fill = border(LINE.repeat(Math.max(0, width - visibleWidth(head) - visibleWidth(right))));
				const top = truncateToWidth(`${head}${fill}${right}`, width, "");
				waveCols = width * 2;
				const bottom = border(animation ? waveLine(width, wave) : LINE.repeat(width));

				const model = ctx.model;
				let meta = model
					? `${bold(model.name ?? model.id)}  ${dim(model.provider)}  ${thinkingLabel(pi.getThinkingLevel())}`
					: dim("no model");
				const usage = subscription.label(model);
				if (usage && visibleWidth(meta) + 2 + visibleWidth(usage) <= inner) meta += `  ${usage}`;

				return [top, row(""), ...content.map(row), row(""), row(meta), bottom, ...below];
			}
		}

		ctx.ui.setEditorComponent((tui, theme, keybindings) => new InputBox(tui, theme, keybindings));
	});
}
