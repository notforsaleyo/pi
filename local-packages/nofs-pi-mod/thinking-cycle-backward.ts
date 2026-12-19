import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	pi.registerShortcut("ctrl+shift+\\", {
		description: "Cycle thinking level backward",
		handler: (ctx) => {
			const model = ctx.model;
			if (!model?.reasoning) {
				ctx.ui.notify("Current model does not support thinking", "warning");
				return;
			}
			const levels = getSupportedThinkingLevels(model);
			const index = levels.indexOf(pi.getThinkingLevel() as (typeof levels)[number]);
			const previous = levels[(index - 1 + levels.length) % levels.length];
			pi.setThinkingLevel(previous);
		},
	});
}
