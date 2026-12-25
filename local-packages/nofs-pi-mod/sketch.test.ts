import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { inflateSync } from "node:zlib";
import { createSketch, openSketch, parseSize } from "./sketch-store.ts";

async function tempDir(t: any) {
	const dir = await mkdtemp(join(tmpdir(), "pi sketch 테스트 "));
	t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
	return dir;
}

test("size is empty or two integers from 1 to 4096", () => {
	assert.deepEqual(parseSize("  "), { width: 320, height: 180 });
	assert.deepEqual(parseSize(" 64  32 "), { width: 64, height: 32 });
	assert.deepEqual(parseSize("1 4096"), { width: 1, height: 4096 });
	for (const bad of ["64", "64x64", "0 64", "64 4097", "-1 5", "1.5 2", "1 2 3", "a b"]) assert.equal(parseSize(bad), undefined, bad);
});

test("creates a white PNG under the next free id, also when called at once", async (t) => {
	const dir = await tempDir(t);
	await writeFile(join(dir, "sketch-7.aseprite"), "");
	await writeFile(join(dir, "sketch-99-copy.png"), "");
	const made = await Promise.all([1, 2, 3].map(() => createSketch(dir, { width: 5, height: 3 })));
	assert.deepEqual(made.map((s) => s.id).sort((a, b) => a - b), [8, 9, 10]);

	const png = await readFile(join(dir, "sketch-8.png"));
	assert.equal(png.readUInt32BE(16), 5);
	assert.equal(png.readUInt32BE(20), 3);
	const pixels = inflateSync(png.subarray(41, 41 + png.readUInt32BE(33)));
	assert.deepEqual(pixels, Buffer.concat(Array(3).fill(Buffer.from([0, ...Array(15).fill(255)]))));
});

test("opens the configured editor, or the default app with a reason", async (t) => {
	const dir = await tempDir(t);
	const config = join(dir, "local-apps.json");
	const script = join(dir, "opener.mjs");
	await writeFile(script, `import { writeFileSync } from "node:fs";
const [name, file] = process.argv.slice(2);
writeFileSync(file + "." + name, "");`);
	const opener = (name: string) => [process.execPath, script, name];
	const cases: [string, string | undefined, string, RegExp | undefined][] = [
		["configured", JSON.stringify({ imageEditor: opener("editor") }), "editor", undefined],
		["no-config", undefined, "default", undefined],
		["no-image-editor", "{}", "default", undefined],
		["missing-program", JSON.stringify({ imageEditor: [join(dir, "none.exe")] }), "default", /ENOENT/],
		["broken-json", "{", "default", /JSON/],
		["wrong-shape", JSON.stringify({ imageEditor: "editor.exe" }), "default", /array of strings/],
	];
	for (const [name, content, expected, reason] of cases) {
		await rm(config, { force: true });
		if (content !== undefined) await writeFile(config, content);
		const warning = await openSketch(join(dir, `${name}.png`), config, opener("default"));
		if (reason) assert.match(warning ?? "", reason, name);
		else assert.equal(warning, undefined, name);
		const opened = async () => (await readdir(dir)).filter((file) => file.startsWith(`${name}.png.`));
		for (let i = 0; i < 100 && !(await opened()).length; i++) await new Promise((done) => setTimeout(done, 50));
		assert.deepEqual(await opened(), [`${name}.png.${expected}`]);
	}
	await assert.rejects(openSketch(join(dir, "x.png"), join(dir, "absent.json"), [join(dir, "none.exe")]), /ENOENT/);
});
