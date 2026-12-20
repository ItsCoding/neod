import { useMemo } from "react";
import { hostName } from "@/components/shell/nav";
import { useConnectivityStatusItem } from "@/features/connectivity/statusItem";
import { useAttention } from "@/features/home/AttentionCard";
import { useHostMetrics } from "@/features/home/useHostMetrics";
import { useHostInfo } from "@/lib/host";
import type { FeatureId } from "@/lib/trpc";
import { attentionMenu } from "./attention-model";
import type { StatusItem } from "./MenuBar";

/**
 * The right-hand status items of the menu bar (spec 9.3): the host, its CPU and memory, and what needs attention.
 * Attention and metrics come from the shared subscriptions, so the menu bar costs no extra stream when a window shows
 * the same data.
 */
export function useStatusItems(features: readonly FeatureId[]): StatusItem[] {
	const hostInfo = useHostInfo().data;
	const attention = useAttention();
	const { latest } = useHostMetrics("1h", features.includes("home"));
	const connectivity = useConnectivityStatusItem();

	return useMemo(() => {
		const items: StatusItem[] = [];
		const errors = attention.filter((item) => item.level === "error").length;
		if (attention.length > 0) {
			items.push({
				id: "attention",
				label:
					attention.length === 1
						? "1 item needs attention"
						: `${attention.length} items need attention`,
				icon: "alert-triangle",
				count: attention.length,
				tone: errors > 0 ? "bad" : "warn",
				// A popover with every item, each a link to the page that shows its cause (P-41).
				menu: attentionMenu(attention),
			});
		}
		if (connectivity) items.push(connectivity);
		if (latest) {
			const memory = Math.round(
				(latest.memory.used / Math.max(1, latest.memory.total)) * 100,
			);
			items.push({
				id: "load",
				label: "Host load",
				icon: "cpu",
				text: `${Math.round(latest.cpuPercent)}% · ${memory}%`,
				href: "/home",
			});
		}
		// The host's name; the browser's own until `host.info` answers (or when it cannot), the operating system in the tooltip.
		const name = hostName(hostInfo);
		items.push({
			id: "host",
			label: `Host ${name}`,
			icon: "server",
			text: name,
			tone: "ok",
			title: hostInfo?.os,
		});
		return items;
	}, [attention, latest, hostInfo, connectivity]);
}
