import { useMemo } from "react";
import { hostName } from "@/components/shell/nav";
import { useConnectivityStatusItem } from "@/features/connectivity/statusItem";
import { useAttentionState } from "@/features/home/attention";
import { useHomeLayout } from "@/features/home/layout-queries";
import { useHostMetrics } from "@/features/home/useHostMetrics";
import { useHostInfo } from "@/lib/host";
import type { FeatureId } from "@/lib/trpc";
import { attentionStatus } from "./attention-model";
import type { StatusItem } from "./MenuBar";

/**
 * The right-hand status items of the menu bar (spec 9.3): the host, its CPU and memory, and what needs attention.
 * Attention and metrics come from the shared subscriptions, so the menu bar costs no extra stream when a window shows
 * the same data.
 */
export function useStatusItems(
	features: readonly FeatureId[],
	/** Opens the list of the open items with their buttons. */
	onOpenList?: () => void,
): StatusItem[] {
	const hostInfo = useHostInfo().data;
	const { items: attention, failed } = useAttentionState();
	const { latest } = useHostMetrics("1h", features.includes("home"));
	const connectivity = useConnectivityStatusItem();
	// The tile is off one of the saved sizes of the Overview: the menu then offers the list itself, so that nothing which can
	// only be answered there is out of reach.
	const layout = useHomeLayout(features.includes("home")).data;
	const hidden = Object.values(layout?.classes ?? {}).some(
		(c) => !c.placements.some((p) => p.kind === "attention"),
	);
	const openList = hidden ? onOpenList : undefined;

	return useMemo(() => {
		const items: StatusItem[] = [];
		const open = attentionStatus(attention, {
			failed,
			...(openList ? { onOpenList: openList } : {}),
		});
		if (open) items.push(open);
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
	}, [attention, failed, openList, latest, hostInfo, connectivity]);
}
