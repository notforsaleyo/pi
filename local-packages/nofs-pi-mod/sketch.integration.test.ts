import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const pkg = process.env.PI_TEST_PACKAGE;
const load = (path: string) => import(pathToFileURL(join(pkg!, path)).href);

test("/sketch adds a block without a turn, and clicking its path opens the configured editor", { skip: !pkg }, async (t) => {
	const [sdk, tui, theme, { loadExtensions }] = await Promise.all([
		"dist/index.js", "node_modules/@earendil-works/pi-tui/dist/index.js", "dist/modes/interactive/theme/theme.js", "dist/core/extensions/loader.js",
	].map(load));
	sdk.initTheme("dark", false);
	const home = await mkdtemp(join(tmpdir(), "pi-sketch-"));
	const saved = { ...process.env };
	Object.assign(process.env, { USERPROFILE: home, HOME: home, PI_CODING_AGENT_DIR: home });
	t.after(async () => {
		for (const key of ["USERPROFILE", "HOME", "PI_CODING_AGENT_DIR"]) saved[key] === undefined ? delete process.env[key] : process.env[key] = saved[key];
		await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
	});
	const script = join(home, "editor.mjs");
	await writeFile(script, 'import { writeFileSync } from "node:fs"; writeFileSync(process.argv[2] + ".opened", "");');
	await writeFile(join(home, "local-apps.json"), JSON.stringify({ imageEditor: [process.execPath, script] }));

	const loaded = await loadExtensions([fileURLToPath(new URL("./sketch.ts", import.meta.url))], home);
	assert.deepEqual(loaded.errors, []);
	const ext = loaded.extensions[0];
	const sent: any[] = [];
	loaded.runtime.sendMessage = (message: any, options: any) => { sent.push({ message, options }); };
	const notes: string[] = [];
	const ctx: any = { ui: { notify: (text: string) => notes.push(text) } };
	for (const handler of ext.handlers.get("session_start")) await handler({}, ctx);
	const opened = async (file: string) => {
		for (let i = 0; i < 100 && !existsSync(`${file}.opened`); i++) await new Promise((done) => setTimeout(done, 50));
		return existsSync(`${file}.opened`);
	};

	await ext.commands.get("sketch").handler("64x64", ctx);
	assert.equal(sent.length, 0);
	assert.match(notes.pop()!, /Usage: \/sketch/);

	await ext.commands.get("sketch").handler("64 32", ctx);
	const file = join(home, "Pictures", "Sketches", "sketch-1.png");
	assert.deepEqual(sent[0].options, { triggerTurn: false });
	assert(sent[0].message.content.startsWith(`Sketch #1 (64x32): ${file}\n`));
	assert(await opened(file));
	await rm(`${file}.opened`);

	const block = new sdk.CustomMessageComponent({ role: "custom", ...sent[0].message }, ext.messageRenderers.get("sketch"));
	const width = 200;
	const rows = block.render(width).map((line: string) => tui.stripTerminalSequences(line));
	assert(rows.some((row: string) => row.includes("[sketch #1]  64x32")));
	const y = rows.findIndex((row: string) => row.includes(file));
	const click = (x: number, clickCount = 1) => block.handleMouse({
		type: "click", button: "left", x, y, screenX: x, screenY: y, width, height: rows.length, shift: false, alt: false, ctrl: false, clickCount,
	});
	assert.equal(click(rows[y].indexOf(file) + file.length), undefined, "blank space after the path is not clickable");
	assert(click(rows[y].indexOf(file))?.handled);
	assert(await opened(file));

	await rm(file);
	click(rows[y].indexOf(file));
	for (let i = 0; i < 100 && !notes.length; i++) await new Promise((done) => setTimeout(done, 20));
	assert.match(notes[0]!, /Could not open the sketch: ENOENT/);
});
