import { basename } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { pickSession, type SessionSelection } from "./session-archive-selector.ts";
import { archiveSessions, moveSession, type SessionArea } from "./session-archive-store.ts";

export default function (pi: ExtensionAPI) {
	let busy = false;
	const run = async (area: SessionArea, args: string, ctx: ExtensionCommandContext) => {
		if (ctx.mode !== "tui") {
			ctx.ui.notify("Session archive commands are only available in the interactive TUI.", "error");
			return;
		}
		if (args.trim()) {
			ctx.ui.notify(area === "sessions" ? "Usage: /archive" : "Usage: /show-archived", "info");
			return;
		}
		if (busy) return;
		busy = true;
		try {
			const agentDir = getAgentDir();
			let selected: SessionSelection | undefined;
			let target: string;
			try {
				selected = await pickSession(ctx, agentDir, area);
				if (!selected) return;
				if (area === "sessions") {
					const { moved, failed } = await archiveSessions(agentDir, selected.paths, ctx.sessionManager.getSessionFile());
					const details = failed.slice(0, 5).map(({ source, message }) => `${basename(source)}: ${message}`);
					if (failed.length > 5) details.push(`and ${failed.length - 5} more. Check the failed sessions again in /archive.`);
					ctx.ui.notify(failed.length
						? [`Archived ${moved} / failed ${failed.length}`, ...details].join("\n")
						: `Archived ${moved} session(s)`, failed.length ? "warning" : "info");
					return;
				}
				// Only replacing the conversation waits; browsing and file moves do not.
				if (selected.resume) {
					if (!ctx.isIdle()) ctx.ui.notify("The selected session will be restored and resumed when the current task finishes.", "info");
					await ctx.waitForIdle();
				}
				target = await moveSession(agentDir, selected.paths[0], area, ctx.sessionManager.getSessionFile());
				ctx.ui.notify(`Restored: ${basename(target)}`, "info");
			} catch (error) {
				ctx.ui.notify(`Failed to move session: ${error instanceof Error ? error.message : String(error)}`, "error");
				return;
			}
			if (!selected.resume) return;

			// Replacement may invalidate ctx even on failure. Keep its error boundary
			// separate from file operations, and never roll back a restored active file.
			try {
				const result = await ctx.switchSession(target, {
					withSession: async (fresh) => {
						fresh.ui.notify("Restored and resumed the archived session.", "info");
					},
				});
				if (result.cancelled) ctx.ui.notify("Resume was cancelled. The restored session can be found with Ctrl+S.", "info");
			} catch (error) {
				throw new Error(`Restored, but could not resume. Reopen it with Ctrl+S: ${target}`, { cause: error });
			}
		} finally {
			busy = false;
		}
	};
	pi.registerCommand("archive", {
		description: "Archive sessions (Ctrl+Space: select; Ctrl+A: toggle all search results; Enter: archive)",
		handler: (args, ctx) => run("sessions", args, ctx),
	});
	pi.registerCommand("show-archived", {
		description: "Browse archived sessions (Enter: restore and resume; Ctrl+U: restore only)",
		handler: (args, ctx) => run("archived-sessions", args, ctx),
	});
}
