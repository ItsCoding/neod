import { useState } from "react";
import { useMachineColourByName } from "@/features/machines/useMachineColours";
import type { AppNav } from "@/features/native/app-navs";
import type {
	SidebarItem,
	SidebarSection,
} from "@/features/native/sidebar-model";
import { useItems, useSummary } from "./queries";
import {
	AddServerSheet,
	available as addServerAvailable,
} from "./servers/AddServerSheet";
import { childLabel, serverDot } from "./servers/model";
import { useServers } from "./servers/queries";
import {
	attentionCount,
	GROUPS,
	isServerGroup,
	KIND_ICON,
	serverOfGroup,
	stateDot,
} from "./shell/model";
import { serverHref } from "./shell/nav";
import { TAKEOUT_HREF, useTakeout } from "./takeout/queries";

/** The numbers of the roots: the Overview shows how many items need a look. */
function useCounts(): Readonly<Record<string, number>> {
	const summary = useSummary();
	const counts: Record<string, number> = {};
	if (summary.data) {
		const n = attentionCount(summary.data.counts);
		if (n > 0) counts.overview = n;
	}
	return counts;
}

/**
 * Below the four roots: the items grouped as neo, Machines, Docker stacks, This host and Other servers (a row for each server with
 * its items below it), each with the dot of its state. The group of other servers ends with its own "Add a server" row.
 */
function useBackupsSidebar(): SidebarSection[] {
	const items = useItems();
	const saved = useServers();
	const takeout = useTakeout();
	const colourOf = useMachineColourByName();
	const [adding, setAdding] = useState(false);
	const loading = items.isPending;
	const all = items.data ?? [];
	const row = (item: (typeof all)[number]): SidebarItem => ({
		id: `item:${item.id}`,
		label: item.name,
		href: `/backups/item/${encodeURIComponent(item.id)}`,
		icon: KIND_ICON[item.kind],
		colour: item.kind === "machine" ? colourOf(item.name) : undefined,
		dot: stateDot(item.state),
	});
	const sections: SidebarSection[] = [];
	for (const group of GROUPS) {
		const list = all.filter((item) => item.group === group.id);
		if (list.length === 0) continue;
		sections.push({ id: group.id, title: group.title, items: list.map(row) });
	}
	// the Google Photos import is not a backup item: its row stands with the cloud accounts once it is set up
	if (takeout.data?.settings) {
		const photos: SidebarItem = {
			id: "photos-import",
			label: "Google Photos",
			href: TAKEOUT_HREF,
			icon: "camera",
		};
		const cloud = sections.find((s) => s.id === "cloud");
		if (cloud) cloud.items.push(photos);
		else
			sections.push({ id: "cloud", title: "Cloud accounts", items: [photos] });
	}
	const serverItems = all.filter((item) => isServerGroup(item.group));
	const known = new Set((saved.data?.servers ?? []).map((s) => s.id));
	// a server is a row with its items below it; the items of a server that was removed stay as plain rows
	const serverRows: SidebarItem[] = (saved.data?.servers ?? []).map(
		(server) => {
			const own = serverItems.filter(
				(item) => item.group === `server:${server.id}`,
			);
			return {
				id: `server:${server.id}`,
				label: server.name,
				href: serverHref(server.id),
				icon: "server" as const,
				dot: serverDot(server, own),
				children: own.map((item) => ({
					...row(item),
					label: childLabel(item.name, server.name),
				})),
			};
		},
	);
	const goneRows = serverItems
		.filter((item) => !known.has(serverOfGroup(item.group)))
		.map(row);
	if (serverRows.length > 0 || goneRows.length > 0 || addServerAvailable) {
		sections.push({
			id: "servers",
			title: "Other servers",
			items: [
				...serverRows,
				...goneRows,
				...(addServerAvailable
					? [
							{
								id: "add-server",
								label: "Add a server",
								icon: "plus" as const,
								onSelect: () => setAdding(true),
							},
						]
					: []),
			],
			footer: addServerAvailable ? (
				<AddServerSheet open={adding} onOpenChange={setAdding} />
			) : null,
		});
	}
	if (sections.length === 0) {
		sections.push({
			id: "items",
			title: "Backed up",
			loading,
			empty: items.isError
				? "Could not load the backups"
				: "Nothing to back up yet",
			items: [],
		});
	}
	return sections;
}

/** Backups: the four roots, then every item with the state it is in. */
export const backupsNav: AppNav = {
	app: "backups",
	native: true,
	roots: [
		{
			id: "overview",
			label: "Overview",
			href: "/backups",
			icon: "shield-check",
		},
		{
			id: "timeline",
			label: "Timeline",
			href: "/backups/timeline",
			icon: "clock",
		},
		{
			id: "storage",
			label: "Storage",
			href: "/backups/storage",
			icon: "database",
		},
		{
			id: "settings",
			label: "Settings",
			href: "/backups/settings",
			icon: "settings",
		},
	],
	useCounts,
	useSidebar: useBackupsSidebar,
};
