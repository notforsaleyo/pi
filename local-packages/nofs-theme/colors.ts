// Shared drawing helpers for input-box.ts and footer.ts. Not listed in package.json, so never loaded as an extension.
// The two extensions may get separate copies of this module: runtime state they share lives on globalThis.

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

export const COMPACT_WIDTH = 56;

const usePua = (width: number) => width >= COMPACT_WIDTH && (globalThis as any).__piPua;

// The wave and spinner share the font's copies of braille at U+F000-F0FF.
const toPua = (s: string) => s.replace(/[\u2800-\u28FF]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0xC800));

// Four consecutive dots travel clockwise around the 4x4 perimeter. Keep frame arrays stable across renders.
const SPINNER = [
	"⠉⠉", "⠈⠙", "\u2800⠹", "\u2800⢸", "\u2800⣰", "⢀⣠",
	"⣀⣀", "⣄⡀", "⣆\u2800", "⡇\u2800", "⠏\u2800", "⠋⠁",
];
const PUA_SPINNER = SPINNER.map(toPua);
const STILL_SPINNER = ["⡁⢈"]; // four corners
export const spinnerFrames = (width: number) => width < COMPACT_WIDTH ? STILL_SPINNER : usePua(width) ? PUA_SPINNER : SPINNER;

// Standard context gauge: two braille cells (16 dots), filled from the bottom-left dot rightward, then row by row upward.
// One dot per 6.25%; 0% still shows one dot.
const GAUGE = [
	"⡀\u2800", "⣀\u2800", "⣀⡀", "⣀⣀",
	"⣄⣀", "⣤⣀", "⣤⣄", "⣤⣤",
	"⣦⣤", "⣶⣤", "⣶⣦", "⣶⣶",
	"⣷⣶", "⣿⣶", "⣿⣷", "⣿⣿",
];

export function gauge(percent: number, width: number): string {
	const p = Number.isFinite(percent) ? Math.min(100, Math.max(0, percent)) : 0;
	if (!usePua(width)) return GAUGE[Math.max(0, Math.ceil(p / 6.25) - 1)]!;

	// U+F100..F140 fill the 8x8 interior from the top left, one pixel per code point.
	if (p === 0) return "\uF100";
	if (p === 100) return "\uF140";
	const pixels = Math.max(1, Math.min(63, Math.round(p * 64 / 100)));
	return String.fromCharCode(0xf100 + pixels);
}

// ── Rainbow text (max effort) ──
const RAINBOW: RGB[] = [[230, 57, 70], [244, 140, 6], [214, 170, 0], [56, 176, 0], [0, 150, 199], [86, 90, 220], [176, 70, 200]];
export const ANIM_MS = 100; // the rainbow shifts one character per ANIM_MS
export const FRAME_MS = 50; // redraw interval while animation is on
let animationEnabled = true;
export const setAnimationEnabled = (enabled: boolean) => void (animationEnabled = enabled);

// Animated: colors rotate and a shine runs across. Off: fixed rainbow. The first `plain` characters are not bold.
function rainbowLabel(text: string, plain = 0): string {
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

// Thinking effort: low green / medium teal / high bold yellow / xhigh bold red / max rainbow "MAX".
// One ◆ per step from medium; the marks are never bold, only the level name.
const THINKING: Record<string, { marks: number; color?: RGB; bold?: boolean }> = {
	low: { marks: 0, color: GREEN },
	medium: { marks: 1, color: TEAL },
	high: { marks: 2, color: YELLOW, bold: true },
	xhigh: { marks: 3, color: RED, bold: true },
	max: { marks: 4 },
};

// Status messages share the palette, but only the level name gets diamond marks.
export function thinkingLabel(level: string, status?: string): string {
	const t = THINKING[level];
	if (!t) return dim(status ?? level);
	if (status !== undefined) return t.color ? fg(t.color, status) : rainbowLabel(status.toUpperCase());
	const marks = t.marks ? `${"◆".repeat(t.marks)} ` : "";
	if (!t.color) return rainbowLabel(`${marks}MAX`, marks.length);
	const name = fg(t.color, level);
	return (marks ? fg(t.color, marks) : "") + (t.bold ? bold(name) : name);
}

// ── Input box bottom wave ──
// Per dot column x (cell x 2): y = amplitude * chop + Σ typing pulses, drawn as one dot in one of the 4 braille rows.
// Time is in seconds. Idle: amplitude 0.45 / speed 0.6 in the middle rows; busy: 1 / 1.5. energy eases at 1.6 per second.
// chop = 0.55 sin(2π(x/26 - clock/2)) + 0.45 sin(2π(x/17 + clock/1.4)), expanded so the x-side sin/cos is computed once per width.
// Typing pulse: a wave packet (gaussian width 10 x cosine length 16) running right from the left edge at 50 dot columns/s,
// fading over 5 s. Its shape is tabulated at 1/100 column steps and only added within ±30 columns of the center (beyond: < 0.0002).
// Work start (snapWave): pulses are cleared and the line is pulled taut from both edges in 0.15 s (the slack squeezes
// into the middle), stays taut until 0.4 s, then the waves spread back in from the left edge, crossing the line by 1 s.
const TAU = 2 * Math.PI;
const SHAPE = Float64Array.from({ length: 6001 }, (_, i) => Math.exp(-(((i - 3000) / 1000) ** 2)) * Math.cos((TAU * (i - 3000)) / 1600));
const DOT = [0x01, 0x02, 0x04, 0x40, 0x08, 0x10, 0x20, 0x80]; // left column top→bottom, right column top→bottom
let grid = { n: -1, y: new Float64Array(0), basis: [] as Float64Array[] }; // rebuilt only when the width changes

export const createWave = () => ({ clock: 0, time: 0, energy: 0, pulses: [] as number[], snap: -Infinity });
export type Wave = ReturnType<typeof createWave>;
export const addPulse = (w: Wave) => void w.pulses.push(w.time);
export const snapWave = (w: Wave) => { w.snap = w.time; w.pulses = []; };
const smooth = (z: number) => (z <= 0 ? 0 : z >= 1 ? 1 : z * z * (3 - 2 * z));

// dt = seconds since the last step, cols = screen width in dot columns. A pulse has faded when 1.3e^(-age/5) < 0.1 (12.8 s).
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
	const since = w.time - w.snap;
	if (since < 1) {
		// Pull: straight from each edge inward (accelerating) with the slack amplified in the middle. Restart: a front
		// from the left with 40 columns of soft edge behind it.
		const pull = (since / 0.15) ** 2, front = ((since - 0.4) / 0.6) * (n + 40);
		for (let x = 0; x < n; x++) {
			const edge = Math.min(x, n - 1 - x);
			y[x] *= since < 0.15 ? smooth((edge - pull * (n / 2 + 20)) / 20) * (1 + 3 * pull) : since < 0.4 ? 0 : smooth((front - x) / 40);
		}
	}
	const row = (v: number) => Math.round(1.5 - 1.5 * Math.max(-1, Math.min(1, v)));
	let out = "";
	for (let i = 0; i < cells; i++) out += String.fromCharCode(0x2800 | DOT[row(y[2 * i]!)]! | DOT[4 + row(y[2 * i + 1]!)]!);
	return usePua(cells) ? toPua(out) : out;
}

// ── Cache timer ── bar of filled █ / empty ░ (told apart by shape; the caller paints it in one color)
export function timerBar(frac: number, cells: number): string {
	const filled = frac <= 0 ? 0 : Math.ceil(Math.min(1, frac) * cells);
	return "█".repeat(filled) + "░".repeat(cells - filled);
}

const pad2 = (n: number) => String(n).padStart(2, "0");
export function formatRemaining(ms: number): string {
	const s = Math.max(0, Math.floor(ms / 1000));
	return s >= 3600 ? `${Math.floor(s / 3600)}:${pad2(Math.floor(s / 60) % 60)}:${pad2(s % 60)}` : `${Math.floor(s / 60)}:${pad2(s % 60)}`;
}
