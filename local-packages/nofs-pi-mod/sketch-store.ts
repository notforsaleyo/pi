import { spawn } from "node:child_process";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { crc32, deflateSync } from "node:zlib";

export interface Sketch { id: number; width: number; height: number; file: string }

const MAX_SIZE = 4096;
const DEFAULT_OPENER = process.platform === "win32" ? ["explorer.exe"] : process.platform === "darwin" ? ["open"] : ["xdg-open"];

export function parseSize(args: string): { width: number; height: number } | undefined {
	if (!args.trim()) return { width: 320, height: 180 };
	const match = /^(\d+)\s+(\d+)$/.exec(args.trim());
	if (!match) return;
	const [width, height] = [Number(match[1]), Number(match[2])];
	if (Math.min(width, height) < 1 || Math.max(width, height) > MAX_SIZE) return;
	return { width, height };
}

function whitePng(width: number, height: number): Buffer {
	const chunk = (type: string, data: Buffer) => {
		const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
		const out = Buffer.alloc(body.length + 8);
		out.writeUInt32BE(data.length, 0);
		body.copy(out, 4);
		out.writeUInt32BE(crc32(body), body.length + 4);
		return out;
	};
	const header = Buffer.alloc(13);
	header.writeUInt32BE(width, 0);
	header.writeUInt32BE(height, 4);
	header[8] = 8; // bits per channel
	header[9] = 2; // RGB
	const row = Buffer.alloc(1 + width * 3, 0xff);
	row[0] = 0; // no row filter
	return Buffer.concat([
		Buffer.from("\x89PNG\r\n\x1a\n", "latin1"),
		chunk("IHDR", header),
		chunk("IDAT", deflateSync(Buffer.concat(Array(height).fill(row)))),
		chunk("IEND", Buffer.alloc(0)),
	]);
}

/** Creates sketch-<id>.png with the next free id. Any extension counts, so sketch-3.aseprite also takes id 3. */
export async function createSketch(dir: string, size: { width: number; height: number }): Promise<Sketch> {
	await mkdir(dir, { recursive: true });
	const png = whitePng(size.width, size.height);
	const used = (await readdir(dir)).map((name) => Number(/^sketch-(\d+)\./i.exec(name)?.[1] ?? 0));
	for (let id = Math.max(0, ...used) + 1; ; id++) {
		const file = join(dir, `sketch-${id}.png`);
		try {
			await writeFile(file, png, { flag: "wx" });
			return { id, ...size, file };
		} catch (error) {
			// Another Pi took this id in the meantime.
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
	}
}

// Resolves once the program has started; it keeps running after Pi exits.
const launch = ([program, ...args]: string[], file: string) => new Promise<void>((resolve, reject) => {
	spawn(program!, [...args, file], { detached: true, stdio: "ignore", cwd: dirname(file) })
		.once("error", reject)
		.once("spawn", resolve)
		.unref();
});

async function readImageEditor(configFile: string): Promise<string[] | undefined> {
	let raw: string;
	try {
		raw = await readFile(configFile, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	const command = JSON.parse(raw)?.imageEditor;
	if (command === undefined) return;
	if (!Array.isArray(command) || !command.length || !command.every((part) => part && typeof part === "string")) {
		throw new Error('"imageEditor" must be a non-empty array of strings');
	}
	return command;
}

/** Opens the file in the configured editor, else in the default app. Returns why the configured editor was not used. */
export async function openSketch(file: string, configFile: string, defaultOpener = DEFAULT_OPENER): Promise<string | undefined> {
	let warning: string | undefined;
	try {
		const command = await readImageEditor(configFile);
		if (command) {
			await launch(command, file);
			return;
		}
	} catch (error) {
		warning = `Opened in the default app because the editor in ${configFile} could not be used: ${(error as Error).message}`;
	}
	await launch(defaultOpener, file);
	return warning;
}
