// nofs-hc-subagent: the `subagent` tool. Children run as interactive pi in
// herdr terminals under this one, started from a project preset
// (<cwd>/.pi/agents/*.md) or defined by the call. The tool waits for each
// child's final reply, returns it, and removes the terminal. See README.md.
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { childCommand, loadConfig, resolveTools, scanAgents, type Agent, type Config } from "./command.ts";
import { family, pickModel } from "./models.ts";
import { childFiles, runChild, type Job, type Outcome } from "./run.ts";

const Call = Type.Object({
	agent: Type.Optional(Type.String({ description: "Preset to start from; omit to define a new subagent" })),
	name: Type.Optional(Type.String({ description: "Terminal name; defaults to the preset name" })),
	role: Type.Optional(Type.String({ description: "Role for the child's system prompt; replaces the preset's" })),
	tools: Type.Optional(
		Type.Array(Type.String(), { description: 'Tool names replace the preset\'s tools; only "+name"/"-name" entries adjust them' }),
	),
	docs: Type.Optional(Type.Array(Type.String(), { description: "Project-relative files to attach, in addition to the preset's" })),
	task: Type.String({ description: "Complete, self-contained task" }),
	model: Type.Optional(Type.String({ description: 'Model, exact or loose ("opus", "gpt 6.1"); the newest match is used' })),
	thinking: Type.Optional(Type.String({ description: 'Thinking level, e.g. "high"' })),
});
type Call = Static<typeof Call>;

export default function (pi: ExtensionAPI) {
	// Children never get this tool: one level of subagents only.
	if (Number(process.env.PI_SUBAGENT_DEPTH) > 0) return;
	const parent = process.env.HC_TERMINAL_ID;
	if (!parent) return;

	pi.on("session_start", (_event, ctx) => {
		pi.registerTool({
			name: "subagent",
			label: "Subagent",
			description: describe(loadConfig(), ctx.cwd, ctx.modelRegistry.getAvailable().map(modelId)),
			promptSnippet: "Spawn subagents from project presets or roles you define, in herdr terminals; returns their final replies.",
			parameters: Type.Object({ calls: Type.Array(Call, { minItems: 1, maxItems: 8 }) }),
			async execute(_toolCallId, params, signal, onUpdate, ctx) {
				// Re-read so edits to config.json or presets apply without /reload.
				const config = loadConfig();
				const agents = scanAgents(ctx.cwd);
				// Check every entry before starting any.
				const jobs = params.calls.map((call) => prepare(call, ctx, agents, config));

				const lines = jobs.map((job) => `${job.label}: starting`);
				const outcomes = await Promise.all(
					jobs.map((job, i) =>
						runChild(job, parent, signal, (line) => {
							lines[i] = `${job.label}: ${line}`;
							onUpdate?.({ content: [{ type: "text", text: lines.join("\n") }], details: {} });
						}).catch((error): Outcome => ({ ok: false, text: signal?.aborted ? "aborted" : message(error) })),
					),
				);
				const text = jobs
					.map((job, i) => `## ${job.label}: ${outcomes[i].ok ? "done" : "failed"}\n\n${outcomes[i].text}`)
					.join("\n\n");
				return { content: [{ type: "text", text }], details: {} };
			},
		});
	});
}

/** Merge a call over its preset, if any, into a ready command. Throws a message the parent can act on. */
function prepare(call: Call, ctx: ExtensionContext, agents: Map<string, Agent>, config: Config): Job {
	const preset = call.agent === undefined ? undefined : agents.get(call.agent);
	if (call.agent !== undefined && !preset) {
		throw new Error(`Unknown preset "${call.agent}". Presets: ${[...agents.keys()].join(", ") || "none"}`);
	}
	const name = call.name || call.agent || "subagent";
	try {
		const available = ctx.modelRegistry.getAvailable();
		const id = pickModel(available.map(modelId), call.model ?? preset?.model ?? config.defaultModel);
		const thinking = call.thinking ?? preset?.thinking ?? config.defaultThinking;
		const levels: string[] = getSupportedThinkingLevels(available.find((m) => modelId(m) === id)!);
		if (thinking && !levels.includes(thinking)) {
			throw new Error(`${id} does not take thinking "${thinking}"; use one of: ${levels.join(", ")}`);
		}
		const jobId = randomUUID();
		const role = call.role ?? preset?.role ?? "";
		const command = childCommand(
			{
				task: call.task,
				cwd: ctx.cwd,
				model: id,
				thinking,
				tools: resolveTools(preset?.tools, call.tools),
				docs: [...new Set([...(preset?.docs ?? []), ...(call.docs ?? [])])],
				docPaths: preset?.docPaths ?? [],
				roleFile: role ? childFiles(jobId).role : undefined,
			},
			config,
			getAgentDir(),
		);
		const label = `${name} (${id}${thinking ? `, ${thinking}` : ""})`;
		return { id: jobId, role, label, name: `${name}-${family(id)}`, cwd: ctx.cwd, command };
	} catch (error) {
		throw new Error(`${name}: ${message(error)}`);
	}
}

function modelId(model: { provider: string; id: string }): string {
	return `${model.provider}/${model.id}`;
}

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Includes the project's presets and its guidance file, if configured and present. */
function describe(config: Config, cwd: string, models: string[]): string {
	const presets = [...scanAgents(cwd).values()].map((a) => {
		const pinned = [a.model, a.thinking && `thinking ${a.thinking}`].filter(Boolean).join(", ");
		return `- ${a.name}${pinned ? ` (${pinned})` : ""}${a.description ? `: ${a.description}` : ""}`;
	});
	const guidancePath = config.guidanceFile && join(cwd, config.guidanceFile);
	const guidance = guidancePath && existsSync(guidancePath) ? readFileSync(guidancePath, "utf8").trim() : undefined;
	const defaults = `${config.defaultModel}${config.defaultThinking ? `, thinking ${config.defaultThinking}` : ""}`;
	return [
		"Spawn subagents: pi children in herdr terminals under this one. The tool waits for their final replies. The user can watch or steer them in herdr.",
		"Entries in `calls` run in parallel, each in its own terminal. A child sees only its role, attached documents, and task: not this conversation, context files, or skills. Make each task complete and self-contained, and preserve paths, identifiers, code, and quoted source text verbatim.",
		`Write every role and task in ${config.promptLanguage}.`,
		"Presets are starting points, not a closed list. `agent` starts from a preset; `role`, `tools`, `docs`, `model`, and `thinking` change it. When no preset fits, omit `agent` and define the subagent with `name`, `role`, and `tools`.",
		`Children have pi's built-in tools and only these extensions: ${config.extensions.map((e) => basename(e)).join(", ")}. Without \`tools\`, a child gets pi's default tools.`,
		`Default model: ${defaults}.`,
		'When the user names a model loosely, e.g. "opus high", pass model "opus" and thinking "high"; the newest available matching model is used.',
		'The user may name models and thinking levels in any language, transliterated or misspelled ("하이쿠 하이", "소냇 미듐", "테라 낮게"). Pass them as the English words of the matching model below ("haiku", "sonnet", "terra") and an English thinking level ("high", "medium", "low").',
		"",
		`Available models: ${models.join(", ")}`,
		"",
		"Presets:",
		...(presets.length ? presets : ["- none"]),
		...(guidance ? ["", `Project guidance (${config.guidanceFile}):`, "", guidance] : []),
	].join("\n");
}
