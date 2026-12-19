import assert from "node:assert/strict";
import { test } from "node:test";
import { addPulse, createWave, formatRemaining, gauge, snapWave, spinnerFrames, stepWave, thinkingLabel, timerBar, type Wave, waveLine } from "./colors.ts";

const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");
// Cells with dots in the top row (0x01, 0x08) or the bottom row (0x40, 0x80) of a braille cell.
const outer = (line: string) => [...line].flatMap((c, i) => ((c.charCodeAt(0) - 0x2800) & 0xC9 ? [i] : []));
const at = (clock: number, energy = 1): Wave => ({ clock, time: 0, energy, pulses: [], snap: -Infinity });

test("work start pulls the line taut from both edges, holds it, then the waves spread back in from the left", () => {
	const flat = "⠤".repeat(40);
	const wave = { ...at(3), time: 10 };
	addPulse(wave);
	snapWave(wave);
	assert.equal(wave.pulses.length, 0, "typing pulses are cleared");
	const view = (since: number) => waveLine(40, { ...wave, time: wave.snap + since });
	assert.notEqual(view(0), flat, "the wave is intact at the start");
	const pulled = view(0.1);
	assert(pulled.slice(0, 10) === flat.slice(0, 10) && pulled.slice(-10) === flat.slice(-10), "both edges are already straight");
	assert.notEqual(pulled.slice(15, 25), flat.slice(15, 25), "the slack is left in the middle");
	assert.equal(view(0.2), flat, "taut");
	assert.equal(view(0.39), flat);
	const back = view(0.6);
	assert(back.slice(0, 10) !== flat.slice(0, 10) && back.slice(20) === flat.slice(20), "spreads in from the left");
	assert.equal(view(1), waveLine(40, { ...wave, snap: -Infinity }), "fully back after 1 s");
});
const withPua = (run: () => void) => {
	(globalThis as any).__piPua = true;
	try { run(); } finally { delete (globalThis as any).__piPua; }
};

test("standard gauge steps one dot per 6.25% and clamps; timer bar and remaining time", () => {
	const [empty, full] = ["⡀\u2800", "⣿⣿"];
	assert.deepEqual([0, 6.25, 6.26, 12.5, 50, 93.75, 93.76, 100, -10, 150, NaN, Infinity].map((p) => gauge(p, 80)),
		[empty, empty, "⣀\u2800", "⣀\u2800", "⣤⣤", "⣿⣷", full, full, empty, full, empty, empty]);
	withPua(() => {
		assert.equal(timerBar(0.5, 4), "██░░", "the timer has no braille to map");
	});
	assert.deepEqual([timerBar(0, 4), timerBar(0.01, 4), timerBar(2, 4)], ["░░░░", "█░░░", "████"]);
	assert.deepEqual([0, 59_999, 300_000, 3_600_000, 3_661_000].map(formatRemaining), ["0:00", "0:59", "5:00", "1:00:00", "1:01:01"]);
});

test("four dots travel clockwise around the square in standard and PUA braille", () => {
	// Bits of the left and right braille cells, starting at the top left.
	const path = [0, 3, 8, 11, 12, 13, 15, 14, 7, 6, 2, 1];
	const expected = (base: number) => path.map((_, i) => {
		const bits = path.concat(path).slice(i, i + 4).reduce((mask, bit) => mask | (1 << bit), 0);
		return String.fromCharCode(base + (bits & 255), base + (bits >> 8));
	});
	assert.deepEqual(spinnerFrames(56), expected(0x2800));
	withPua(() => {
		assert.deepEqual(spinnerFrames(56), expected(0xf000));
		assert.deepEqual(spinnerFrames(55), ["⡁⢈"]);
	});
});

test("PUA meter maps each of the 65 pixel counts to one consecutive glyph", () => {
	withPua(() => {
		for (let pixels = 0; pixels <= 64; pixels++) {
			assert.equal(gauge(pixels * 100 / 64, 56), String.fromCharCode(0xf100 + pixels));
		}
		assert.equal(gauge(0.1, 56), "\uF101");
		assert.equal(gauge(99.9, 56), "\uF13F");
		assert.equal(gauge(50, 55), "⣤⣤");
	});
});

test("status text shares the level color without marks; max uses bold rainbow capitals", () => {
	for (const level of ["low", "medium", "high", "xhigh"]) {
		const color = thinkingLabel(level).match(/^\x1b\[38;2;[\d;]+m/)![0];
		assert.equal(thinkingLabel(level, "Working"), color + "Working\x1b[39m");
	}
	assert.equal(thinkingLabel("off", "Working"), "\x1b[2mWorking\x1b[22m");
	const max = thinkingLabel("max", "Working");
	assert.equal(plain(max), "WORKING");
	assert(max.startsWith("\x1b[1m") && max.endsWith("\x1b[22m"));
	assert.equal(max.match(/\x1b\[38;2;/g)?.length, 7);
});

test("effort marks are never bold; max reads MAX", () => {
	assert.equal(thinkingLabel("high"), "\x1b[38;2;190;140;0m◆◆ \x1b[39m\x1b[1m\x1b[38;2;190;140;0mhigh\x1b[39m\x1b[22m");
	assert.equal(thinkingLabel("low"), "\x1b[38;2;56;150;60mlow\x1b[39m");
	assert.equal(thinkingLabel("off"), "\x1b[2moff\x1b[22m");
	const max = thinkingLabel("max");
	assert.equal(plain(max), "◆◆◆◆ MAX");
	assert(max.indexOf("\x1b[1m") > max.lastIndexOf("◆"), "marks come before the bold part");
});

test("the wave draws one dot per dot column and changes shape; idle stays in the middle rows", () => {
	for (let i = 0; i < 60; i++) {
		const line = waveLine(40, at(i * 0.1));
		assert.match(line, /^[\u2800-\u28FF]{40}$/);
		assert([...line].every((c) => (c.charCodeAt(0) - 0x2800).toString(2).replaceAll("0", "").length === 2));
	}
	const shifted = (clock: number) => waveLine(40, at(clock + 0.2)).slice(1) === waveLine(40, at(clock)).slice(0, 39);
	assert(!Array.from({ length: 20 }, (_, i) => shifted(i * 0.1)).every(Boolean), "not a plain sideways scroll");
	withPua(() => assert.match(waveLine(56, at(0.3)), /^[\uF000-\uF0FF]{56}$/));
	for (let clock = 0; clock < 12; clock += 0.06) assert.equal(outer(waveLine(80, at(clock, 0))).length, 0);
	assert(Array.from({ length: 40 }, (_, i) => outer(waveLine(80, at(i * 0.1))).length).some(Boolean), "busy reaches the outer rows");
});

test("energy eases between idle and busy speed by elapsed time, not frame rate", () => {
	const wave = createWave();
	const speed = (busy: boolean, dt = 0.1) => {
		const clock = wave.clock;
		stepWave(wave, busy, dt);
		return (wave.clock - clock) / dt;
	};
	const first = speed(true);
	assert(first > 0.6 && first < 0.8, "energy rises gradually");
	for (let i = 0; i < 40; i++) speed(true);
	assert(Math.abs(speed(true) - 1.5) < 0.01, "busy speed per second");
	for (let i = 0; i < 60; i++) speed(false);
	assert(Math.abs(speed(false) - 0.6) < 0.01, "idle speed per second");
	const [coarse, fine] = [createWave(), createWave()];
	for (let i = 0; i < 10; i++) stepWave(coarse, true, 0.1);
	for (let i = 0; i < 20; i++) stepWave(fine, true, 0.05);
	assert(Math.abs(coarse.energy - fine.energy) < 1e-9 && Math.abs(coarse.clock - fine.clock) < 0.02);
});

test("typing pulses enter at the left, travel right, fade, and are removed when faded or past the edge", () => {
	const wave = createWave();
	addPulse(wave);
	const seen: number[][] = [];
	for (let i = 1; i <= 200; i++) {
		stepWave(wave, false, 0.05);
		seen[i] = outer(waveLine(300, wave));
	}
	assert(seen[6]!.length && Math.max(...seen[6]!) < 10, "starts at the left edge");
	assert(Math.min(...seen[30]!) > Math.max(...seen[6]!), "travels right");
	assert(seen[60]!.length && !seen[200]!.length, "fades as it travels");
	assert.equal(wave.pulses.length, 1);
	for (let i = 0; i < 40; i++) stepWave(wave, false, 0.1);
	assert.equal(wave.pulses.length, 0, "faded pulses are removed (12.8 s)");
	addPulse(wave);
	let steps = 0;
	for (; wave.pulses.length && steps < 200; steps++) stepWave(wave, false, 0.1, 160);
	assert(steps >= 40 && steps <= 41, `a pulse past an 80-cell line is removed after (160 + 40) / 50 s (${steps} steps)`);
});
