import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { childCommand, resolveTools, scanAgents, taskMessage, type ChildSpec, type Config } from "./command.ts";

const config: Config = {
	promptLanguage: "English",
	taskNote: "NOTE",
	docPathsIntro: "Read first:",
	defaultModel: "opus",
	args: ["--no-session"],
	extensions: ["builtin:codemode", "ext/a.ts"],
};

/** A project with .pi/agents/, docs/a.md, docs/b.md and ext/a.ts. */
function project(t: TestContext): string {
	const dir = mkdtempSync(join(tmpdir(), "nofs-hc-subagent-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	for (const sub of [".pi/agents", "docs", "ext"]) mkdirSync(join(dir, sub), { recursive: true });
	for (const file of ["docs/a.md", "docs/b.md", "ext/a.ts"]) writeFileSync(join(dir, file), "");
	return dir;
}

function spec(cwd: string, overrides: Partial<ChildSpec> = {}, task = "Do it."): ChildSpec {
	return { task, cwd, model: "anthropic/claude-opus-5-5", thinking: "high", docs: [], docPaths: [], ...overrides };
}

test("presets: frontmatter defaults and the body as the role", (t) => {
	const dir = project(t);
	const agents = join(dir, ".pi", "agents");
	const rev = `---
name: ignored
description: "Reviews: diffs"
model: opus
thinking: high
tools: [read, grep]
docs: docs/a.md
doc-paths: 'docs/b.md'
  indented: ignored
# comment: ignored
---

You review.`;
	writeFileSync(join(agents, "rev.md"), rev.replace(/\n/g, "\r\n"));
	writeFileSync(join(agents, "bare.md"), "---\ndescription: x\n---\nRole.\n");
	writeFileSync(join(agents, "notes.txt"), "---\nmodel: x\n---\n");

	const scan = scanAgents(dir);
	assert.deepEqual([...scan.keys()], ["bare", "rev"]);
	assert.deepEqual(scan.get("rev"), {
		name: "rev",
		description: "Reviews: diffs",
		model: "opus",
		thinking: "high",
		tools: ["read", "grep"],
		docs: ["docs/a.md"],
		docPaths: ["docs/b.md"],
		role: "You review.",
	});
	const bare = { name: "bare", description: "x", model: undefined, thinking: undefined, tools: undefined, docs: [], docPaths: [], role: "Role." };
	assert.deepEqual(scan.get("bare"), bare);
	assert.equal(scanAgents(join(dir, "docs")).size, 0);
});

test("call tools replace or adjust the preset's", () => {
	assert.deepEqual(resolveTools(["read", "grep"], undefined), ["read", "grep"]);
	assert.deepEqual(resolveTools(["read", "grep"], ["ls"]), ["ls"]);
	assert.deepEqual(resolveTools(["read", "grep"], ["+edit", "-grep"]), ["read", "edit"]);
	assert.deepEqual(resolveTools(undefined, ["+edit"]), ["+edit"]);
	assert.throws(() => resolveTools(["read"], ["-read"]), /no tools left/);
});

test("the command loads only the allowlist and child.ts, and attaches docs and the role", (t) => {
	const dir = project(t);
	const { command, args } = childCommand(spec(dir, { tools: ["read", "grep"], docs: ["docs/a.md"], roleFile: "R.md" }), config, dir);
	assert.equal(command, process.execPath);
	assert.deepEqual(args, [
		process.argv[1],
		"--no-session",
		"--no-extensions",
		...["-e", "builtin:codemode", "-e", join(dir, "ext/a.ts"), "-e", join(import.meta.dirname, "child.ts")],
		...["--model", "anthropic/claude-opus-5-5", "--thinking", "high", "--tools", "read,grep", "--append-system-prompt", "R.md"],
		...["--", "@docs/a.md", "Do it.\n\nNOTE"],
	]);
});

test("missing documents, missing extensions and long tasks are refused", (t) => {
	const dir = project(t);
	assert.throws(() => childCommand(spec(dir, { docPaths: ["docs/nope.md"] }), config, dir), /document not found: docs\/nope.md/);
	assert.throws(() => childCommand(spec(dir), config, join(dir, "elsewhere")), /extension not found/);
	assert.throws(() => childCommand(spec(dir, {}, "x".repeat(40_000)), config, dir), /command line would be/);
});

test("the message lists doc-paths, then the task, then the note", () => {
	const message = taskMessage(spec(".", { docPaths: ["docs/a.md", "docs/b.md"] }, "  Review.\n"), config);
	assert.equal(message, "Read first:\n- docs/a.md\n- docs/b.md\n\nReview.\n\nNOTE");
	assert.equal(taskMessage(spec(".", {}, "@x look"), config), " @x look\n\nNOTE");
});
