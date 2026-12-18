import { execFile } from "node:child_process";
import { watch, type FSWatcher } from "node:fs";
import { basename, isAbsolute, relative, resolve } from "node:path";

export type GitStatus = { branch: string; dirty: boolean; ahead: number; behind: number };

export function parseGitStatus(output: string): GitStatus {
	const status: GitStatus = { branch: "detached", dirty: false, ahead: 0, behind: 0 };
	const records = output.split("\0");
	for (let i = 0; i < records.length; i++) {
		const record = records[i]!;
		const counts = /^# branch\.ab \+(\d+) -(\d+)$/.exec(record);
		if (record.startsWith("# branch.head ")) status.branch = record === "# branch.head (detached)" ? "detached" : record.slice(14);
		else if (counts) [status.ahead, status.behind] = [Number(counts[1]), Number(counts[2])];
		else if (/^[12u?] /.test(record)) {
			status.dirty = true;
			if (record[0] === "2") i++; // The next NUL record is the rename's original path.
		}
	}
	return status;
}

export function gitLabel(status: GitStatus): string {
	return `${status.branch}${status.dirty ? " *" : ""}` +
		(status.ahead ? `↑ ${status.ahead}` : "") +
		(status.behind ? `${status.ahead ? " " : ""}↓ ${status.behind}` : "");
}

function git(cwd: string, args: string[], signal: AbortSignal, input?: string): Promise<string> {
	return new Promise((done, fail) => {
		const child = execFile("git", ["--no-optional-locks", ...args], {
			cwd, encoding: "utf8", windowsHide: true, timeout: 10_000, maxBuffer: 4 * 1024 * 1024, signal,
		}, (error, stdout) => (error && !(args[0] === "check-ignore" && error.code === 1) ? fail(error) : done(stdout)));
		child.stdin?.on("error", () => {}); // A failed/aborted Git process may close stdin early.
		child.stdin?.end(input);
	});
}

// `path` relative to `parent` with forward slashes, or undefined when it lies outside `parent`.
function within(parent: string, path: string): string | undefined {
	const name = relative(parent, path).replaceAll("\\", "/");
	return name === ".." || name.startsWith("../") || isAbsolute(name) ? undefined : name;
}

// Git dir entries that change the status; lock files never do.
const GIT_STATE = /^(HEAD|index|config|packed-refs|shallow|info\/exclude|refs(\/.*)?|reftable(\/.*)?)$/;

// Like VS Code: debounce filesystem events, serialize queries, and leave a cooldown after a query.
// No timer runs when there are no pending changes; ignored-file decisions are cached until Git rules change.
// `changed` receives the status, null outside a repository, or undefined when the query failed.
export function watchGitStatus(cwd: string, changed: (status: GitStatus | null | undefined) => void, watchError: () => void) {
	const controller = new AbortController(), { signal } = controller; // aborted = disposed
	const watchers: FSWatcher[] = [];
	const pending = new Set<string>(), ignored = new Set<string>();
	let root: string | undefined, gitDirs: string[] = [];
	let running = false, force = false, warned = false, lastFinished = 0;
	let queuedAt: number | undefined, timer: ReturnType<typeof setTimeout> | undefined;
	const report = (status: GitStatus | null | undefined) => { if (!signal.aborted) changed(status); };

	function schedule() {
		if (signal.aborted || running) return;
		clearTimeout(timer);
		const now = Date.now();
		queuedAt ??= now;
		// Continuous output to ignored session logs must not postpone the first ignore check forever.
		const due = Math.max(lastFinished + 5000, Math.min(now + 1000, queuedAt + 5000));
		timer = setTimeout(() => void refresh(), Math.max(0, due - now));
		timer.unref?.();
	}

	function forceRefresh(clearIgnored = false) {
		if (clearIgnored) ignored.clear();
		force = true;
		schedule();
	}

	function onChange(directory: string, filename: string | null) {
		if (signal.aborted) return;
		if (!filename) return forceRefresh();
		const full = resolve(directory, filename);
		const inGitDir = gitDirs.map((gitDir) => within(gitDir, full)).find((name) => name !== undefined);
		if (inGitDir !== undefined) {
			if (!inGitDir.endsWith(".lock") && GIT_STATE.test(inGitDir)) forceRefresh(true);
			return;
		}
		const name = relative(root!, full).replaceAll("\\", "/");
		if (basename(full) === ".gitignore" || name === ".git") forceRefresh(true);
		else if (!ignored.has(name)) {
			pending.add(name);
			schedule();
		}
	}

	function watchFailed() {
		if (signal.aborted || warned) return;
		warned = true;
		watchError();
	}

	function attach(directory: string) {
		try {
			const watcher = watch(directory, { recursive: true }, (_event, filename) => onChange(directory, filename));
			watchers.push(watcher.on("error", watchFailed));
			watcher.unref();
		} catch {
			watchFailed();
		}
	}

	async function refresh() {
		timer = undefined;
		queuedAt = undefined;
		if (signal.aborted || running) return;
		running = true;
		const forced = force, paths = [...pending];
		force = false;
		pending.clear();
		try {
			if (!root) {
				const args = ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-dir", "--git-common-dir"];
				const locations = await git(cwd, args, signal).catch((error) => {
					report(/not a git repository/i.test(String(error)) ? null : undefined);
				});
				if (locations === undefined || signal.aborted) return;
				const [repo, gitDir, commonDir] = locations.trim().split(/\r?\n/);
				root = resolve(repo!);
				gitDirs = [...new Set([resolve(gitDir!), resolve(commonDir!)])];
				attach(root);
				for (const directory of gitDirs) if (within(root, directory) === undefined) attach(directory);
			} else if (!forced && paths.length) {
				const excluded = await git(root, ["check-ignore", "--stdin", "-z"], signal, paths.join("\0") + "\0");
				for (const name of excluded.split("\0")) if (name) ignored.add(name);
				if (paths.every((name) => ignored.has(name))) return;
			}
			report(parseGitStatus(await git(root, ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=normal"], signal)));
		} catch {
			report(undefined); // Never show stale clean/ahead state after a failed query.
		} finally {
			running = false;
			lastFinished = Date.now();
			if (force || pending.size) schedule();
		}
	}

	void refresh();
	return {
		refresh: () => forceRefresh(),
		dispose() {
			controller.abort();
			clearTimeout(timer);
			for (const watcher of watchers) watcher.close();
		},
	};
}
