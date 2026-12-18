// input-box.ts / footer.ts 공용 색 헬퍼. package.json 의 extensions 에 없으므로 확장으로 로드되지 않음

export type RGB = [number, number, number];

export const GREEN: RGB = [56, 150, 60];
export const TEAL: RGB = [0, 150, 170];
export const YELLOW: RGB = [190, 140, 0];
export const ORANGE: RGB = [230, 110, 0];
export const RED: RGB = [220, 0, 0];
export const BLUE: RGB = [30, 100, 220];

export const fg = (rgb: RGB, s: string) => `\x1b[38;2;${rgb[0]};${rgb[1]};${rgb[2]}m${s}\x1b[39m`;
export const bold = (s: string) => `\x1b[1m${s}\x1b[22m`;
export const dim = (s: string) => `\x1b[2m${s}\x1b[22m`;

// Context gauge: two braille cells (16 dots), filled from the bottom-left dot rightward, then row by row upward.
// One dot per 6.25%; 0% still shows one dot.
const GAUGE = [
	"⡀\u2800", "⣀\u2800", "⣀⡀", "⣀⣀",
	"⣄⣀", "⣤⣀", "⣤⣄", "⣤⣤",
	"⣦⣤", "⣶⣤", "⣶⣦", "⣶⣶",
	"⣷⣶", "⣿⣶", "⣿⣷", "⣿⣿",
];

// /braille pua: draw braille (U+2800-28FF) with the font's PUA copies (U+F000-F0FF) instead.
// Shared through globalThis because input-box.ts and footer.ts may load separate copies of this module.
export const braille = (s: string) =>
	(globalThis as any).__piBraillePua ? s.replace(/[\u2800-\u28FF]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0xC800)) : s;

export function gauge(percent: number): string {
	const p = Number.isFinite(percent) ? Math.min(100, Math.max(0, percent)) : 0;
	return braille(GAUGE[Math.max(0, Math.ceil(p / 6.25) - 1)]!);
}

const RAINBOW: RGB[] = [
	[230, 57, 70],
	[244, 140, 6],
	[214, 170, 0],
	[56, 176, 0],
	[0, 150, 199],
	[86, 90, 220],
	[176, 70, 200],
];

export const ANIM_MS = 100; // 무지개 글자가 한 칸씩 도는 간격
export const FRAME_MS = 50; // 애니메이션이 켜진 동안 화면 갱신 주기
let animationEnabled = true;
export function setAnimationEnabled(enabled: boolean): void {
	animationEnabled = enabled;
}

// 끄면 기존의 고정 무지개색으로 표시한다.
// 앞의 plain 글자(◆ 등)는 굵게 하지 않는다.
export function rainbowLabel(text: string, plain = 0): string {
	const shift = animationEnabled ? Math.floor(Date.now() / ANIM_MS) : 0;
	const shine = (shift % (text.length + 8)) - 2;
	const chars = [...text].map((c, i) => {
		const base = RAINBOW[(i + shift) % RAINBOW.length]!;
		const d = Math.abs(i - shine);
		const f = animationEnabled ? (d === 0 ? 0.6 : d === 1 ? 0.3 : 0) : 0;
		return fg(base.map((v) => Math.round(v + (255 - v) * f)) as RGB, c);
	});
	return chars.slice(0, plain).join("") + bold(chars.slice(plain).join(""));
}

// 추론 강도: low 초록 / medium 청록 / high 굵은 노랑 / xhigh 굵은 빨강 / max 무지개
// medium 부터 ◆ 1개, 이후 단계마다 1개씩 추가. ◆ 는 굵게 하지 않고 단계 이름만 굵게 한다.
const MARK = "◆";
const THINKING: Record<string, { bolts: number; color?: RGB; bold?: boolean; label?: string }> = {
	low: { bolts: 0, color: GREEN },
	medium: { bolts: 1, color: TEAL },
	high: { bolts: 2, color: YELLOW, bold: true },
	xhigh: { bolts: 3, color: RED, bold: true },
	max: { bolts: 4, label: "MAX" }, // 무지개
};

export function thinkingLabel(level: string): string {
	const t = THINKING[level];
	if (!t) return dim(level);
	const marks = t.bolts ? `${MARK.repeat(t.bolts)} ` : "";
	const name = t.label ?? level;
	if (!t.color) return rainbowLabel(marks + name, marks.length);
	return (marks ? fg(t.color, marks) : "") + (t.bold ? bold(fg(t.color, name)) : fg(t.color, name));
}

// ── 입력창 하단 물결 ──
// 점 열 x(칸 x 2)마다 y = 진폭 * chop + Σ 타이핑 파동 을 braille 4행 중 하나에 찍는다. 시간은 초 단위(deltatime).
// 평소엔 진폭 0.45/속도 0.6 으로 가운데 두 행에서 꾸물거리고, 작업 중엔 1/1.5. energy 가 초당 1.6 비율로 따라간다.
// chop = 0.55 sin(2π(x/26 - clock/2)) + 0.45 sin(2π(x/17 + clock/1.4)). 덧셈정리로 풀어 x 쪽 sin/cos 는 폭마다 한 번만 계산한다.
// 타이핑 파동: 왼쪽 끝에서 초당 50 점 열로 달리며 5초에 걸쳐 잦아드는 물결 묶음(가우스 폭 10 x 코사인 간격 16).
// 모양은 1/100 열 간격 표로 미리 계산해 두고 중심 ±30 열 안만 더한다(그 밖은 0.0002 미만). 잦아들었거나 화면을 지나가면 지운다.
const TAU = 2 * Math.PI;
const SHAPE = Float64Array.from({ length: 6001 }, (_, i) => Math.exp(-(((i - 3000) / 1000) ** 2)) * Math.cos((TAU * (i - 3000)) / 1600));
const DOT = [0x01, 0x02, 0x04, 0x40, 0x08, 0x10, 0x20, 0x80]; // 왼쪽 열 위→아래, 오른쪽 열 위→아래
let grid = { n: -1, y: new Float64Array(0), basis: [] as Float64Array[] }; // 폭이 바뀔 때만 다시 만든다

export const createWave = () => ({ clock: 0, time: 0, energy: 0, pulses: [] as number[] });
export type Wave = ReturnType<typeof createWave>;
export const addPulse = (w: Wave) => void w.pulses.push(w.time);

// dt = 지난 프레임 뒤 흐른 초, cols = 화면 폭(점 열). 1.3e^(-age/5) < 0.1 이면 잦아든 것(12.8초).
export function stepWave(w: Wave, busy: boolean, dt: number, cols = Infinity): void {
	w.energy += (+busy - w.energy) * (1 - Math.exp(-1.6 * dt));
	w.clock += (0.6 + 0.9 * w.energy) * dt;
	w.time += dt;
	w.pulses = w.pulses.filter((born) => w.time - born < 12.8 && 50 * (w.time - born) < cols + 40);
}

export function waveLine(cells: number, w: Wave): string {
	const n = cells * 2;
	if (grid.n !== n) grid = { n, y: new Float64Array(n), basis: [26, 17].flatMap((L) => [Math.sin, Math.cos].map((f) => Float64Array.from({ length: n }, (_, x) => f((TAU * (x + 0.5)) / L)))) };
	const { y } = grid, [s1, c1, s2, c2] = grid.basis as [Float64Array, Float64Array, Float64Array, Float64Array];
	const amp = 0.45 + 0.55 * w.energy, p = (TAU * w.clock) / 2, q = (TAU * w.clock) / 1.4;
	const a1 = 0.55 * amp * Math.cos(p), b1 = 0.55 * amp * Math.sin(p), a2 = 0.45 * amp * Math.cos(q), b2 = 0.45 * amp * Math.sin(q);
	for (let x = 0; x < n; x++) y[x] = a1 * s1[x]! - b1 * c1[x]! + a2 * s2[x]! + b2 * c2[x]!;
	for (const born of w.pulses) {
		const age = w.time - born, center = 50 * age - 10, a = 1.3 * Math.exp(-age / 5);
		for (let x = Math.max(0, Math.ceil(center - 30.5)); x < Math.min(n, center + 29.5); x++) y[x] += a * SHAPE[Math.round((x + 0.5 - center) * 100) + 3000]!;
	}
	const row = (v: number) => Math.round(1.5 - 1.5 * Math.max(-1, Math.min(1, v)));
	let out = "";
	for (let i = 0; i < cells; i++) out += String.fromCharCode(0x2800 | DOT[row(y[2 * i]!)]! | DOT[4 + row(y[2 * i + 1]!)]!);
	return braille(out);
}

// ── 캐시 타이머 ──
// 막대 문자: 채움 █ / 빈칸 braille ⣿. 색은 부르는 쪽에서 모드 색 하나로 칠한다 (모양으로만 구분)
const FULL = "█";
const EMPTY = "⣿";

export function timerBar(frac: number, cells: number): string {
	const filled = frac <= 0 ? 0 : Math.ceil(Math.min(1, frac) * cells);
	return FULL.repeat(filled) + braille(EMPTY.repeat(cells - filled));
}

export function formatRemaining(ms: number): string {
	const s = Math.max(0, Math.floor(ms / 1000));
	if (s >= 3600) {
		return `${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
	}
	return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}
