// Presets: <cwd>/.pi/agents/<name>.md. The frontmatter holds defaults; the
// body is the child's role. A call may change any of them.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type Agent = {
	name: string;
	description: string;
	/** Defaults a call may override; config.json fills in when absent. The model may be a loose name like "opus". */
	model?: string;
	thinking?: string;
	/** pi --tools; undefined means pi's default tools. */
	tools?: string[];
	/** Project-relative files attached to the task as @file. */
	docs: string[];
	/** Project-relative files listed in the task for the child to read. */
	docPaths: string[];
	/** The text after the frontmatter, appended to the child's system prompt. */
	role: string;
};

/** Empty when the project has no preset directory. */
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

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(\r?\n|$)/;

/** Flat `key: value` lines between the leading `---` fences. Other keys and indented lines are ignored. */
export function frontmatter(text: string): Record<string, string> {
	const block = FRONTMATTER.exec(text)?.[1] ?? "";
	const fields: Record<string, string> = {};
	for (const line of block.split(/\r?\n/)) {
		if (!line || /^[\s#]/.test(line)) continue;
		const colon = line.indexOf(":");
		if (colon > 0) fields[line.slice(0, colon).trim()] = unquote(line.slice(colon + 1).trim());
	}
	return fields;
}

/** `a, b` or `[a, b]`. */
function list(value: string | undefined): string[] {
	if (!value) return [];
	return value
		.replace(/^\[|\]$/g, "")
		.split(",")
		.map((item) => unquote(item.trim()))
		.filter(Boolean);
}

function unquote(value: string): string {
	return /^(["']).*\1$/.test(value) ? value.slice(1, -1) : value;
}
