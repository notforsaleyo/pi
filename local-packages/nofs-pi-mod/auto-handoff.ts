import { readFileSync } from "node:fs";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";

export const AUTO_HANDOFF_ENTRY = "auto-handoff";
const NUDGE_ENTRY = "auto-handoff-nudge";
const NUDGE = "Context usage has reached the automatic handoff threshold. Do not start a new unit of work or try to finish the entire remaining request. Bring only the work currently in progress to a nearby safe stopping point, including any necessary checks. Respect the current mode and pending approvals. When ready, call request_handoff by itself; the harness will then ask you to write the handoff note and pass it to the next session. If already finished or blocked, request handoff without doing additional work.";
export const AUTO_HANDOFF_TASK = "Continue only the unfinished work already requested by the user, from the recorded stopping point. Do not repeat completed work or expand the scope. Respect pending approvals and unanswered questions; if blocked or everything is complete, stop and wait for the user.";

type Thresholds = { providers: Record<string, number>; models: Record<string, number> };
const isRecord = (value: unknown): value is Record<string, unknown> =>
	!!value && typeof value === "object" && !Array.isArray(value);

export function parseThresholds(value: unknown): Thresholds {
	if (!isRecord(value)) throw new Error("Config must be an object.");
	const table = (key: keyof Thresholds) => {
		const entries = value[key] ?? {};
		if (!isRecord(entries)) throw new Error(`${key} must be an object.`);
		return Object.fromEntries(Object.entries(entries).map(([name, percent]) => {
			if (typeof percent !== "number" || !Number.isFinite(percent) || percent <= 0 || percent >= 100) {
				throw new Error(`${key}.${name}: usage must be a number greater than 0 and less than 100.`);
			}
			return [name, percent];
		}));
	};
	return { providers: table("providers"), models: table("models") };
}

export function handoffThreshold(config: Thresholds, provider: string, model: string): number | undefined {
	const key = `${provider}/${model}`;
	if (Object.hasOwn(config.models, key)) return config.models[key];
	if (Object.hasOwn(config.providers, provider)) return config.providers[provider];
}

export function nextHandoffName(name: string | undefined): string {
	const current = name?.trim() || "Unnamed";
	const match = /^(.*)_(\d+)$/.exec(current);
	return match ? `${match[1]}_${BigInt(match[2]!) + 1n}` : `${current}_1`;
}

// Registered only from handoff.ts; not a separate extension entry point.
export function registerAutoHandoff(pi: ExtensionAPI, handoff: (ctx: ExtensionCommandContext) => Promise<boolean>) {
	const state = { enabled: false, busy: false, disposed: false };
	const g = globalThis as any;
	let pending = false; // model requested a switch via request_handoff
	let nudged = false;
	let interrupted = false;
	let runningAuto = false;
	let firstResumeTurn = false;
	let config: Thresholds | undefined;
	let configError = "";
	try {
		config = parseThresholds(JSON.parse(readFileSync(new URL("./auto-handoff.json", import.meta.url), "utf8")));
	} catch (error) {
		configError = `auto-handoff.json: ${(error as Error).message}`;
	}
	const render = () => {
		g.__piAutoHandoff = { enabled: state.enabled };
		g.__piInputBox?.requestRender?.();
	};
	// Re-enabling while on keeps the nudge record; turning off or newly on allows nudging again.
	const apply = (enabled: boolean) => {
		if (!enabled || !state.enabled) nudged = false;
		state.enabled = enabled;
	};
	const setEnabled = (enabled: boolean) => {
		pi.appendEntry(AUTO_HANDOFF_ENTRY, { enabled });
		apply(enabled);
		if (!enabled) pending = false;
		render();
	};
	const restore = (ctx: ExtensionContext) => {
		state.enabled = false;
		nudged = false;
		for (const entry of ctx.sessionManager.getBranch()) {
			const data = entry.type === "custom" && entry.customType === AUTO_HANDOFF_ENTRY ? entry.data as any : undefined;
			if (typeof data?.enabled === "boolean") apply(data.enabled);
			if (entry.type === "custom_message" && entry.customType === NUDGE_ENTRY && state.enabled) nudged = true;
		}
		if (!config) state.enabled = false;
		pending = false;
		interrupted = false;
		render();
	};
	// Run by the argument-less /auto-handoff call scheduled from agent_settled.
	const runAutomatic = async (ctx: ExtensionCommandContext) => {
		pending = false;
		if (ctx.hasPendingMessages()) return;
		state.busy = runningAuto = true;
		let switched = false;
		try {
			switched = await handoff(ctx);
		} catch (error) {
			if (state.disposed) throw error;
			ctx.ui.notify(`Automatic handoff failed: ${(error as Error).message}`, "error");
		} finally {
			state.busy = runningAuto = false;
			if (!switched && !state.disposed && state.enabled) {
				setEnabled(false);
				ctx.ui.notify("Automatic handoff was turned off to prevent repeated failures. Check the cause, then turn it back on with /auto-handoff on.", "warning");
			}
		}
	};

	pi.on("session_start", (event, ctx) => {
		restore(ctx);
		firstResumeTurn = event.reason === "new" && state.enabled;
		if (configError) ctx.ui.notify(configError, "warning");
	});
	pi.on("session_tree", (_event, ctx) => restore(ctx));
	pi.on("session_shutdown", () => {
		state.disposed = true;
		pending = false;
		delete g.__piAutoHandoff;
		g.__piInputBox?.requestRender?.();
	});

	pi.registerCommand("auto-handoff", {
		description: "Automatic context handoff: /auto-handoff [on|off] (default: off)",
		getArgumentCompletions: (prefix) => ["on", "off"].filter((s) => s.startsWith(prefix)).map((value) => ({ value, label: value })),
		handler: async (args, ctx) => {
			const value = args.trim().toLowerCase();
			if (!value && pending && state.enabled && !state.busy && ctx.isIdle()) return runAutomatic(ctx);
			if (value !== "on" && value !== "off") ctx.ui.notify("Usage: /auto-handoff [on|off]", "info");
			else if (value === "on" && !config) ctx.ui.notify(configError, "error");
			else setEnabled(value === "on");
		},
	});

	pi.registerTool({
		name: "request_handoff",
		label: "Request Handoff",
		description: "After an automatic handoff nudge, call this tool by itself once the current work is at a safe stopping point. The harness will request a handoff note and continue in a new session. This does not authorize additional work or bypass pending approvals.",
		exposure: "model-only",
		parameters: { type: "object", properties: {}, additionalProperties: false },
		async execute(_id, _params, signal, _onUpdate, ctx) {
			if (!state.enabled || !nudged || state.busy || state.disposed || signal?.aborted || ctx.hasPendingMessages()) {
				return { content: [{ type: "text", text: "Handoff is not available: it must be enabled and nudged, with no cancellation, queued input, or handoff already in progress. Follow the user's current instructions." }], details: {}, isError: true };
			}
			pending = true;
			return { content: [{ type: "text", text: "Handoff requested. After this tool batch finishes, the harness will ask you to write the note." }], details: {}, terminate: true };
		},
	});

	pi.on("turn_end", (event, ctx) => {
		// The turn that ends because of the abort after a request must not cancel the scheduled switch.
		if (!state.enabled || state.busy || interrupted) return;
		if (event.outcome !== "completed" || ctx.signal?.aborted || ctx.hasPendingMessages()) {
			pending = false;
			return;
		}
		if (pending) {
			// Stop only after the model requested it; parallel tool results of this turn are all stored by now.
			interrupted = true;
			ctx.abort();
			return;
		}
		// Avoids repeating an empty handoff when the first turn after a handoff ends without doing any work.
		const onlyResumed = firstResumeTurn && event.toolResults.length === 0;
		firstResumeTurn = false;
		if (onlyResumed || nudged || !ctx.model || !config) return;
		const threshold = handoffThreshold(config, ctx.model.provider, ctx.model.id);
		const percent = ctx.getContextUsage()?.percent;
		if (threshold === undefined || percent == null || !Number.isFinite(percent) || percent < threshold) return;
		nudged = true;
		return {
			entries: [...event.entries, { type: "custom_message", customType: NUDGE_ENTRY, content: NUDGE, display: true }],
			continue: true,
		};
	});
	pi.on("agent_settled", (event, ctx) => {
		if (event.aborted && !interrupted) pending = false;
		interrupted = false;
		if (!pending || !state.enabled || state.busy) return;
		if (ctx.hasPendingMessages()) {
			pending = false;
			return;
		}
		// Awaiting here would deadlock with the settled dispatch; the command runs after all handlers finish.
		pi.sendUserMessage("/auto-handoff", { expandPromptTemplates: true });
	});
	pi.on("session_before_compact", (event) => {
		// Keep manual compaction and overflow recovery; only avoid threshold compaction that races with the switch/summary.
		if (event.reason === "threshold" && (pending || runningAuto)) return { cancel: true };
	});
	return Object.assign(state, { setEnabled });
}
