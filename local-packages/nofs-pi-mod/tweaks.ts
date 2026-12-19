import { unlinkSync, writeSync } from "node:fs";
import { extname, isAbsolute } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// thinking-cycle-backward.ts imports the pi-ai runtime, so it is kept separate (this file is tested without the SDK).
export default function (pi: ExtensionAPI) {
	pi.registerShortcut("shift+delete", {
		description: "Clear the input editor",
		handler: async (ctx) => ctx.ui.setEditorText(""),
	});

	pi.registerCommand("exit", {
		description: "Quit Pi (alias of /quit)",
		handler: async (_args, ctx) => ctx.shutdown(),
	});

	let pendingFile: string | undefined;
	pi.on("session_shutdown", (event) => {
		const file = pendingFile;
		pendingFile = undefined;
		if (event.reason !== "quit" || !file) return;

		// Later session_shutdown handlers may still save the session, so delete at actual process exit.
		process.once("exit", () => {
			try {
				unlinkSync(file);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
					process.exitCode = 1;
					writeSync(2, `\n/purge: Failed to delete the session file: ${file}\n${String(error)}\n`);
					return;
				}
			}
			writeSync(2, `\n/purge: Session file deleted. The resume instructions above no longer apply.\n${file}\n`);
		});
	});

	pi.registerCommand("purge", {
		description: "Delete the current session permanently after confirmation, then quit Pi",
		handler: async (args, ctx) => {
			if (args.trim()) {
				ctx.ui.notify("Usage: /purge", "info");
				return;
			}
			if (!ctx.hasUI) return;
			if (!ctx.isIdle() || ctx.hasPendingMessages()) {
				ctx.ui.notify("Finish or cancel the running task and queued messages, then run /purge.", "warning");
				return;
			}
			const file = ctx.sessionManager.getSessionFile();
			if (file && (!isAbsolute(file) || extname(file) !== ".jsonl")) {
				ctx.ui.notify("Cannot determine the current session file path. Aborting.", "error");
				return;
			}
			const confirmed = await ctx.ui.confirm("Delete current session?", "Delete the current session permanently and quit Pi?");
			if (!confirmed) return;
			if (!ctx.isIdle() || ctx.hasPendingMessages() || ctx.sessionManager.getSessionFile() !== file) {
				ctx.ui.notify("The session state changed during confirmation. Aborted; run /purge again.", "warning");
				return;
			}
			pendingFile = file;
			ctx.shutdown();
		},
	});
}
