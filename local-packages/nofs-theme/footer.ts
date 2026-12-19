import { basename } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { BLUE, fg, gauge, GREEN, RED, YELLOW } from "./colors.ts";
import { gitLabel, watchGitStatus, type GitStatus } from "./footer-git.ts";

// One-line footer:
//   ⌂ <folder> - <session name>   <git status>   <context gauge> <used>/<total> - ✅<session cache ratio> - <last 5 turns ratio>

const ANON = "\x1b[1;31;4m!! 익명의 세션 !!\x1b[22;24;39m";
const RECENT_TURNS = 5; // the "recent" cache ratio is token-weighted over the last N assistant messages
const fmt = (n: number) => (n < 1000 ? `${n}` : n < 1_000_000 ? `${(n / 1000).toFixed(1)}k` : `${(n / 1_000_000).toFixed(2)}M`);

// [cacheRead, all input tokens] over the whole branch and over the recent turns.
function cacheUsage(sm: ExtensionContext["sessionManager"]) {
	const usages = sm.getBranch().flatMap((e) =>
		e.type === "message" && e.message.role === "assistant" ? [(e.message as AssistantMessage).usage] : []);
	const sum = (list: AssistantMessage["usage"][]) =>
		list.reduce<[number, number]>(([read, total], u) => [read + u.cacheRead, total + u.input + u.cacheRead + u.cacheWrite], [0, 0]);
	return { session: sum(usages), recent: sum(usages.slice(-RECENT_TURNS)) };
}

export default function (pi: ExtensionAPI) {
	let gitMonitor: ReturnType<typeof watchGitStatus> | undefined;
	pi.on("agent_settled", () => gitMonitor?.refresh());
	pi.on("session_shutdown", () => gitMonitor?.dispose());
	pi.on("session_start", (_e, ctx) => {
		if (!ctx.hasUI) return;
		// Cache countdown redraws also refresh the footer; only re-sum usage when the leaf changes.
		let cachedLeaf: string | null | undefined;
		let cached: ReturnType<typeof cacheUsage> = { session: [0, 0], recent: [0, 0] };

		ctx.ui.setFooter((tui, theme, footerData) => {
			gitMonitor?.dispose();
			let gitStatus: GitStatus | null | undefined;
			const monitor = watchGitStatus(ctx.cwd, (status) => {
				gitStatus = status;
				tui.requestRender();
			}, () => ctx.ui.notify("Git 파일 감시에 실패했습니다. 턴 종료 시 상태를 갱신합니다.", "warning"));
			gitMonitor = monitor;
			const unsub = footerData.onBranchChange(() => monitor.refresh());
			const sep = theme.fg("dim", " - ");
			const ratio = ([read, total]: [number, number], prefix = "") => {
				if (!(total > 0)) return theme.fg("dim", `${prefix}--`);
				const r = (read / total) * 100;
				return fg(r >= 95 ? BLUE : r >= 90 ? GREEN : r >= 80 ? YELLOW : RED, `${prefix}${r.toFixed(1)}%`);
			};

			const build = (width: number): string => {
				const leaf = ctx.sessionManager.getLeafId();
				if (leaf !== cachedLeaf) [cachedLeaf, cached] = [leaf, cacheUsage(ctx.sessionManager)];
				const name = pi.getSessionName();
				const left = theme.fg("accent", `⌂ ${basename(ctx.cwd ?? process.cwd()) || "/"}`) + sep + (name ? theme.fg("text", name) : ANON);
				// Behind always wins over dirty; an unavailable query is never painted as clean.
				const mid = gitStatus
					? fg(gitStatus.behind > 0 ? RED : gitStatus.dirty ? YELLOW : BLUE, `⎇ ${gitLabel(gitStatus)}`)
					: gitStatus === null
						? theme.fg("dim", "∅ no git")
						: theme.fg("dim", `⎇ ${footerData.getGitBranch() ?? "git"} ?`);
				const context = ctx.getContextUsage();
				const tokens = context?.tokens;
				const capacity = context?.contextWindow ?? ctx.model?.contextWindow;
				const percent = context?.percent ?? (tokens != null && capacity != null && capacity > 0 ? tokens / capacity * 100 : 0);
				const right = fg([0, 0, 0], gauge(percent, width)) + // the context gauge is always black
					theme.fg("text", ` ${tokens == null ? "--" : fmt(tokens)}/${capacity == null ? "--" : fmt(capacity)}`) +
					sep + ratio(cached.session, "✅") + sep + ratio(cached.recent);

				// Full layout: left, centered middle, right (>= 1 space on each side).
				const lw = visibleWidth(left), mw = visibleWidth(mid), rw = visibleWidth(right);
				const free = width - lw - mw - rw;
				if (free >= 2) return left + " ".repeat(Math.floor(free / 2)) + mid + " ".repeat(free - Math.floor(free / 2)) + right;
				// Too narrow: drop the middle, then trim the left, then keep only the right.
				if (width - lw - rw >= 1) return left + " ".repeat(width - lw - rw) + right;
				if (width - rw - 1 >= 4) return truncateToWidth(left, width - rw - 1) + " " + right;
				return truncateToWidth(right, width);
			};

			return {
				dispose() {
					unsub();
					monitor.dispose();
					if (gitMonitor === monitor) gitMonitor = undefined;
				},
				invalidate() {},
				// pi/ctx go stale after reload or session replacement; never throw from render.
				render(width: number): string[] {
					try {
						return [build(width)];
					} catch {
						return [""];
					}
				},
			};
		});
	});
}
