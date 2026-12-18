import assert from "node:assert/strict";
import { test } from "node:test";
import { addPulse, createWave, stepWave, thinkingLabel, type Wave, waveLine } from "./colors.ts";

const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");
const dots = (c: string) => (c.charCodeAt(0) - 0x2800).toString(2).replaceAll("0", "").length;
// Dots in the top row (0x01, 0x08) or the bottom row (0x40, 0x80) of a braille cell.
const edge = (line: string) => [...line].some((c) => (c.charCodeAt(0) - 0x2800) & 0xC9);
const at = (clock: number, energy = 1): Wave => ({ clock, time: 0, energy, pulses: [] });

test("max effort reads MAX in caps and effort marks are never bold", () => {
	const max = thinkingLabel("max");
	assert.equal(plain(max), "◆◆◆◆ MAX");
	assert(max.indexOf("\x1b[1m") > max.lastIndexOf("◆"), "marks come before the bold part");
	assert.equal(plain(thinkingLabel("xhigh")), "◆◆◆ xhigh");
});

test("the wave draws one braille dot per dot column and changes shape, not just position", () => {
	for (let i = 0; i < 60; i++) {
		const line = waveLine(40, at(i * 0.1));
		assert.match(line, /^[\u2800-\u28FF]{40}$/);
		assert([...line].every((c) => dots(c) === 2), "exactly one dot per dot column");
	}
	const shifted = (clock: number) => waveLine(40, at(clock + 0.2)).slice(1) === waveLine(40, at(clock)).slice(0, 39);
	assert(!Array.from({ length: 20 }, (_, i) => shifted(i * 0.1)).every(Boolean), "not a plain sideways scroll");
	(globalThis as any).__piBraillePua = true;
	try {
		assert.match(waveLine(40, at(0.3)), /^[\uF000-\uF0FF]{40}$/);
	} finally {
		delete (globalThis as any).__piBraillePua;
	}
});

test("idle wave squirms in the middle rows; busy wave is larger and faster, with a smooth handover", () => {
	for (let clock = 0; clock < 12; clock += 0.06) assert(!edge(waveLine(80, at(clock, 0))), "idle stays in the middle two rows");
	assert(Array.from({ length: 40 }, (_, i) => edge(waveLine(80, at(i * 0.1, 1)))).some(Boolean), "busy reaches top and bottom rows");

	const wave = createWave();
	const step = (busy: boolean, dt = 0.1) => {
		const clock = wave.clock;
		stepWave(wave, busy, dt);
		return (wave.clock - clock) / dt;
	};
	const first = step(true);
	assert(first > 0.6 && first < 0.8, "energy rises gradually, not in one jump");
	for (let i = 0; i < 40; i++) step(true);
	assert(wave.energy > 0.99);
	assert(Math.abs(step(true) - 1.5) < 0.01, "busy speed per second");
	for (let i = 0; i < 60; i++) step(false);
	assert(wave.energy < 0.01);
	assert(Math.abs(step(false) - 0.6) < 0.01, "idle speed per second");
});

test("motion depends on elapsed time, not on the frame rate", () => {
	const coarse = createWave();
	const fine = createWave();
	for (let i = 0; i < 10; i++) stepWave(coarse, true, 0.1);
	for (let i = 0; i < 20; i++) stepWave(fine, true, 0.05);
	assert(Math.abs(coarse.time - fine.time) < 1e-9);
	assert(Math.abs(coarse.energy - fine.energy) < 1e-9);
	assert(Math.abs(coarse.clock - fine.clock) < 0.02);
});

test("typing pulses enter at the left edge, travel right, fade, and add to the base wave", () => {
	// The idle wave never reaches the outer rows, so outer-row cells show where the pulse is.
	const outer = (line: string) => [...line].flatMap((c, i) => ((c.charCodeAt(0) - 0x2800) & 0xC9 ? [i] : []));
	const wave = createWave();
	addPulse(wave);
	const seen: number[][] = [];
	for (let i = 1; i <= 200; i++) {
		stepWave(wave, false, 0.05);
		seen[i] = outer(waveLine(300, wave));
	}
	assert(seen[6]!.length && Math.max(...seen[6]!) < 10, "starts at the left edge");
	assert(Math.min(...seen[30]!) > Math.max(...seen[6]!), "travels right");
	assert(seen[60]!.length && seen[200]!.length === 0, "fades as it travels");
	assert(!edge(waveLine(300, { ...wave, pulses: [] })), "without the pulse the same wave stays in the middle");
});

test("pulses are unlimited; only faded or passed pulses disappear", () => {
	const wave = createWave();
	for (let i = 0; i < 100; i++) {
		addPulse(wave);
		stepWave(wave, false, 0.01);
	}
	assert.equal(wave.pulses.length, 100, "every input keeps its pulse");
	for (let i = 0; i < 200; i++) stepWave(wave, false, 0.1);
	assert.equal(wave.pulses.length, 0, "faded pulses are removed");

	const narrow = createWave();
	addPulse(narrow);
	let steps = 0;
	while (narrow.pulses.length && steps < 200) {
		stepWave(narrow, false, 0.1, 160);
		steps++;
	}
	assert(steps < 60, `a pulse that ran past an 80-cell line is removed early (${steps} steps)`);
});
