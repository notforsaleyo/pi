import { access } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Box, MouseRegion, Text, visibleWidth } from "@earendil-works/pi-tui";
import { createSketch, openSketch, parseSize, type Sketch } from "./sketch-store.ts";

export default function (pi: ExtensionAPI) {
	let current: ExtensionContext | undefined; // renderers get no ctx
	pi.on("session_start", (_event, ctx) => { current = ctx; });

	const open = async (file: string) => {
		try {
			await access(file);
			const warning = await openSketch(file, join(getAgentDir(), "local-apps.json"));
			if (warning) current?.ui.notify(warning, "warning");
		} catch (error) {
			current?.ui.notify(`Could not open the sketch: ${(error as Error).message}`, "error");
		}
	};

	pi.registerCommand("sketch", {
		description: "Create a blank image and open it in your image editor (usage: /sketch [width height])",
		handler: async (args, ctx) => {
			const size = parseSize(args);
			if (!size) {
				ctx.ui.notify("Usage: /sketch [width height] (1 to 4096 each, default 320 180)", "info");
				return;
			}
			let sketch: Sketch;
			try {
				sketch = await createSketch(join(homedir(), "Pictures", "Sketches"), size);
			} catch (error) {
				ctx.ui.notify(`Could not create the sketch: ${(error as Error).message}`, "error");
				return;
			}
			pi.sendMessage({
				customType: "sketch",
				content: `Sketch #${sketch.id} (${sketch.width}x${sketch.height}): ${sketch.file}\nThe user is drawing in this file. Read it when they refer to this sketch.`,
				display: true,
				details: sketch,
			}, { triggerTurn: false });
			await open(sketch.file);
		},
	});

	pi.registerMessageRenderer<Sketch>("sketch", ({ details }, { outputPad }, theme) => {
		if (!details) return;
		const { id, width, height, file } = details;
		const box = new Box(outputPad, 1, (text) => theme.bg("customMessageBg", text));
		box.addChild(new Text(`${theme.fg("customMessageLabel", theme.bold(`[sketch #${id}]`))}  ${theme.fg("customMessageText", `${width}x${height}`)}`, 0, 0));
		// Not an OSC 8 link: Pi would open that in the default app instead of the configured editor.
		box.addChild(new MouseRegion(new Text(theme.fg("accent", theme.underline(file)), 0, 0), (event) => {
			const onPath = event.y * event.width + event.x < visibleWidth(file);
			if (event.type !== "click" || event.button !== "left" || !onPath) return;
			if ((event.clickCount ?? 1) === 1) void open(file);
			return { handled: true };
		}));
		return box;
	});
}
