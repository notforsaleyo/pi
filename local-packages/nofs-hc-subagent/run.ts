// Run one child in a herdr terminal under the parent, through the herdr-core
// CLI (`hc`), wait for its result file, and remove the terminal.
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { ChildResult } from "./child.ts";
import type { Command } from "./command.ts";

export type Outcome = { ok: boolean; text: string };
/** `id` names the child's files (see `childFiles`); `role` is written to the role file the command names, if any. */
export type Job = { id: string; role: string; label: string; name: string; cwd: string; command: Command };
/** `hc get --json`; state is "live" while the program runs. */
type Terminal = { state: string; exit_code?: number | null; status?: { state?: string; msg?: string } | null };

/** Job, result, and role files of running children. */
const WORK_DIR = join(tmpdir(), "nofs-hc-subagent");
const NAME_MAX = 32;
const POLL_MS = 1000;

/** The temporary files of one child; all are removed when it ends. */
export function childFiles(id: string) {
	const file = (suffix: string) => join(WORK_DIR, `${id}.${suffix}`);
	return { job: file("job.json"), result: file("result.json"), role: file("role.md") };
}

/** Start the child, wait for its outcome, then remove its terminal and files. */
export async function runChild(job: Job, parent: string, signal: AbortSignal | undefined, onStatus: (line: string) => void): Promise<Outcome> {
	mkdirSync(WORK_DIR, { recursive: true });
	const files = childFiles(job.id);
	const env = { NOFS_HC_RESULT: files.result, PI_SUBAGENT_DEPTH: "1" };

	let terminal: string | undefined;
	try {
		if (job.role) writeFileSync(files.role, job.role);
		writeFileSync(files.job, JSON.stringify({ ...job.command, env }));
		const argv = [process.execPath, join(import.meta.dirname, "launcher.mjs"), files.job];
		// Named after `job.name`; `-2`, `-3`... is added while it is taken. Not
		// abortable: an aborted `hc run` could leave a terminal behind whose
		// address was never returned.
		const base = terminalName(job.name);
		let name = base;
		for (let n = 2; ; n++) {
			try {
				const out = await hc(["run", "--bg", "--json", "--no-notify", "--name", name, "--parent", parent, "--cwd", job.cwd, "--", ...argv]);
				terminal = (JSON.parse(out) as { address: string }).address;
			} catch (error) {
				if (!String(error).includes('"name_taken"')) throw error;
			}
			if (terminal) break;
			if (n > 99) throw new Error(`no free terminal name for ${base}`);
			name = `${base}-${n}`;
		}

		// The result file marks completion. Terminal status only feeds the progress
		// line; herdr reports idle before the task starts, so it cannot. A blocked
		// child is shown and waited on, not failed.
		let shown = "";
		while (!existsSync(files.result)) {
			const t = JSON.parse(await hc(["get", terminal, "--json"], signal)) as Terminal;
			if (t.state !== "live") {
				const screen = (await hc(["read", terminal, "--lines", "20"]).catch(() => "")).trim();
				const text = `The child exited (code ${t.exit_code ?? "unknown"}) before it replied.`;
				return { ok: false, text: screen ? `${text}\n\nLast screen:\n${screen}` : text };
			}
			const status = t.status?.state ?? "starting";
			const line = status === "blocked" ? `${name} blocked: ${t.status?.msg || "waiting for input"} (answer it in herdr)` : `${name} ${status}`;
			if (line !== shown) onStatus((shown = line));
			await sleep(POLL_MS, undefined, { signal });
		}
		const result = JSON.parse(readFileSync(files.result, "utf8")) as ChildResult;
		const text = result.text || "(empty reply)";
		return result.error ? { ok: false, text: `${text}\n\n[error] ${result.error}` } : { ok: true, text };
	} finally {
		// End the program and drop the terminal; neither step throws.
		if (terminal) for (const step of ["kill", "rm"]) await hc([step, terminal, "--json"]).catch(() => {});
		for (const file of Object.values(files)) rmSync(file, { force: true });
	}
}

function hc(args: string[], signal?: AbortSignal): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile("hc", args, { signal, timeout: 20_000, maxBuffer: 8 << 20 }, (error, stdout, stderr) => {
			if (!error) return resolve(stdout);
			if (signal?.aborted) return reject(signal.reason);
			reject(new Error(`hc ${args[0]}: ${(stderr || stdout || error.message).trim()}`));
		});
	});
}

/** hc names: 1-32 of a-z 0-9 - _, with room for a `-NN` suffix. */
function terminalName(name: string): string {
	const clean = name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
	return clean.slice(0, NAME_MAX - 3) || "subagent";
}
