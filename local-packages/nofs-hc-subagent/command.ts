// What a child gets: config.json, project presets, and the pi command line it
// starts with.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

/** config.json: global settings for every child. */
export type Config = {
	promptLanguage: string; // Language the parent writes tasks in.
	taskNote: string; // Appended to every task.
	docPathsIntro: string; // Heading above the `doc-paths` list in the task.
	defaultModel: string; // Model for calls and presets that name none; exact or loose.
	defaultThinking?: string; // Thinking level for calls and presets that name none.
	guidanceFile?: string; // Project-relative file whose text the parent gets in the tool description, e.g. delegation rules.
	args: string[]; // pi arguments for every child.
	extensions: string[]; // The only extensions a child loads: paths relative to the pi agent dir, or builtin:<name>.
};

/** Read on every use, so edits apply without /reload. */
export function loadConfig(): Config {
	return JSON.parse(readFileSync(join(import.meta.dirname, "config.json"), "utf8"));
}

type Settings = {
	thinking?: string;
	/** pi --tools; undefined means pi's default tools. */
	tools?: string[];
	/** Project-relative files attached to the task as @file. */
	docs: string[];
	/** Project-relative files listed in the task for the child to read. */
	docPaths: string[];
};
/** A preset: defaults a call may override; config.json fills in when absent. The model may be a loose name like "opus". */
export type Agent = Settings & { name: string; description: string; model?: string; role: string };
/** One child, with the preset and the call already merged: an exact provider/id model, and the file whose text pi appends to the child's system prompt. */
export type ChildSpec = Settings & { task: string; cwd: string; model: string; roleFile?: string };

/**
 * Presets: <cwd>/.pi/agents/<name>.md. The frontmatter holds defaults; the
 * body (the role) is appended to the child's system prompt. Empty when the
 * project has no preset directory.
 */
export function scanAgents(cwd: string): Map<string, Agent> {
	const agents = new Map<string, Agent>();
	const dir = join(cwd, ".pi", "agents");
	if (!existsSync(dir)) return agents;
	for (const file of readdirSync(dir).filter((f) => f.endsWith(".md")).sort()) {
		const text = readFileSync(join(dir, file), "utf8");
		const fields = frontmatter(text);
		const name = file.slice(0, -".md".length);
		agents.set(name, {
			name,
			description: fields.description ?? "",
			model: fields.model || undefined,
			thinking: fields.thinking || undefined,
			tools: fields.tools ? list(fields.tools) : undefined,
			docs: list(fields.docs),
			docPaths: list(fields["doc-paths"]),
			role: text.replace(FRONTMATTER, "").trim(),
		});
	}
	return agents;
}

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(\r?\n|$)/;

/** Flat `key: value` lines between the leading `---` fences. Other keys, comments and indented lines are ignored. */
function frontmatter(text: string): Record<string, string> {
	const fields: Record<string, string> = {};
	for (const line of (FRONTMATTER.exec(text)?.[1] ?? "").split(/\r?\n/)) {
		const [, key, value] = /^([^\s#:][^:]*):(.*)/s.exec(line) ?? [];
		if (key) fields[key.trim()] = unquote(value.trim());
	}
	return fields;
}

/** `a, b` or `[a, b]`. */
function list(value: string | undefined): string[] {
	return (value ?? "")
		.replace(/^\[|\]$/g, "")
		.split(",")
		.map((item) => unquote(item.trim()))
		.filter(Boolean);
}

function unquote(value: string): string {
	return /^(["']).*\1$/.test(value) ? value.slice(1, -1) : value;
}

/**
 * The tools a call ends up with. Plain names replace the preset's list;
 * a list of only "+name"/"-name" entries adjusts it, or is left to pi to
 * apply to its defaults when the preset names no tools.
 */
export function resolveTools(base: string[] | undefined, override: string[] | undefined): string[] | undefined {
	if (!override?.length) return base;
	if (!base || !override.every((t) => t.startsWith("+") || t.startsWith("-"))) return override;
	const tools = new Set(base);
	for (const t of override) t.startsWith("+") ? tools.add(t.slice(1)) : tools.delete(t.slice(1));
	if (!tools.size) throw new Error("no tools left after the adjustments");
	return [...tools];
}

export type Command = { command: string; args: string[] };

/** Windows caps a command line at 32,767 characters; leave room for quoting. */
const MAX_COMMAND_LINE = 32_000;

/**
 * pi run by the same node and CLI script as this parent, with only the
 * configured extensions plus child.ts, which reports the final reply.
 * Throws when a document or extension is missing or the command is too long.
 */
export function childCommand(spec: ChildSpec, config: Config, agentDir: string): Command {
	for (const file of [...spec.docs, ...spec.docPaths]) {
		if (!existsSync(resolve(spec.cwd, file))) throw new Error(`document not found: ${file}`);
	}

	const args = [process.argv[1], ...config.args, "--no-extensions"];
	for (const ext of config.extensions) {
		const path = ext.startsWith("builtin:") || isAbsolute(ext) ? ext : join(agentDir, ext);
		if (!ext.startsWith("builtin:") && !existsSync(path)) throw new Error(`config.json: extension not found: ${path}`);
		args.push("-e", path);
	}
	args.push("-e", join(import.meta.dirname, "child.ts"), "--model", spec.model);
	if (spec.thinking) args.push("--thinking", spec.thinking);
	if (spec.tools?.length) args.push("--tools", spec.tools.join(","));
	if (spec.roleFile) args.push("--append-system-prompt", spec.roleFile);
	// pi reads @files itself, so document contents never go on the command line.
	args.push("--", ...spec.docs.map((doc) => `@${doc}`), taskMessage(spec, config));

	const length = [process.execPath, ...args].reduce((sum, arg) => sum + arg.length + 3, 0);
	if (length > MAX_COMMAND_LINE) {
		throw new Error(`the command line would be ${length} characters (limit ${MAX_COMMAND_LINE}); shorten the task`);
	}
	return { command: process.execPath, args };
}

/** The first message: documents to read, the task, the task note. */
export function taskMessage(spec: ChildSpec, config: Config): string {
	const parts: string[] = [];
	if (spec.docPaths.length) parts.push([config.docPathsIntro, ...spec.docPaths.map((path) => `- ${path}`)].join("\n"));
	parts.push(spec.task.trim(), config.taskNote);
	const text = parts.filter(Boolean).join("\n\n");
	// pi would read a message starting with "@" as a file.
	return text.startsWith("@") ? ` ${text}` : text;
}
