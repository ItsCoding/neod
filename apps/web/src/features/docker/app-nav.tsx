import type { Stack } from "@neo/shared";
import { useState } from "react";
import { isAway, stateBadge } from "@/features/docker/format";
import { PublicUrlsDialog } from "@/features/docker/PublicUrlsDialog";
import {
	useContainers,
	useDockerFeatures,
	useImageProjects,
	useImages,
	useNetworks,
	useVolumes,
} from "@/features/docker/queries";
import { StackIcon } from "@/features/docker/StackIcon";
import { awayWord, stackBox } from "@/features/docker/stack-box";
import {
	tunnelKind,
	tunnelText,
	useTunnelStatus,
} from "@/features/docker/tunnel";
import { useStacks } from "@/features/docker/useStacks";
import {
	type MachineBoxes,
	useMachineBoxes,
} from "@/features/machines/useMachineBoxes";
import type { AppNav } from "@/features/native/app-navs";
import type {
	SidebarItem,
	SidebarSection,
} from "@/features/native/sidebar-model";

const byName = (a: { name: string }, b: { name: string }) =>
	a.name.localeCompare(b.name);

/** What a stack's row says of its box, once there is a second one. */
function boxLine(s: Stack, boxes: MachineBoxes): Partial<SidebarItem> {
	const far = stackBox(s, boxes);
	const box = far?.box ?? (far ? undefined : boxes.byId.get("local"));
	const name = far?.name ?? box?.name;
	if (!name) return {};
	if (!isAway(s)) return { sub: name, colour: box?.color };
	const word = awayWord(box);
	return {
		sub: `${name} · ${word}`,
		colour: box?.color,
		dot: "neutral",
		dotText: word.charAt(0).toUpperCase() + word.slice(1),
		off: true,
	};
}

/** The live lists of the five roots (a root shows none before its list has arrived). */
function useCounts(): Readonly<Record<string, number>> {
	const { stacks, status } = useStacks();
	const containers = useContainers().data;
	const images = useImages({ everywhere: true }).data;
	const volumes = useVolumes().data;
	const networks = useNetworks().data;
	const counts: Record<string, number> = {};
	if (status !== "loading") counts.stacks = stacks.length;
	if (containers) counts.containers = containers.length;
	if (images) counts.images = images.length;
	if (volumes) counts.volumes = volumes.length;
	if (networks) counts.networks = networks.length;
	return counts;
}

/**
 * Below the five root sections: every stack with the dot of its state, the image projects (`feat/stack-files`) and, when
 * the host has the Cloudflare Tunnel, its state and the number of public names, which opens Public URLs.
 */
function useDockerSidebar(): SidebarSection[] {
	const { stacks, status } = useStacks();
	const boxes = useMachineBoxes();
	const projects = useImageProjects().data ?? [];
	const features = useDockerFeatures();
	const tunnel = useTunnelStatus(features.tunnel);
	const [urls, setUrls] = useState(false);

	const sections: SidebarSection[] = [
		{
			id: "stacks",
			title: "All stacks",
			action: { label: "New stack", icon: "plus", href: "/docker/new" },
			loading: status === "loading",
			empty: status === "live" ? "No stacks yet" : "Could not load stacks",
			items: [...stacks].sort(byName).map((s) => ({
				id: `stack:${s.name}`,
				label: s.name,
				href: `/docker/${encodeURIComponent(s.name)}`,
				icon: "layers" as const,
				// the picture leads the row when the stack has one; it falls back to the same glyph
				lead: s.icon ? <StackIcon stack={s} size="sm" /> : undefined,
				dot: stateBadge(s.state, s.sleep).kind,
				...boxLine(s, boxes),
			})),
		},
	];
	if (projects.length > 0) {
		sections.push({
			id: "image-projects",
			title: "Image projects",
			items: [...projects].sort(byName).map((p) => ({
				id: `image:${p.name}`,
				label: p.name,
				href: `/docker/images/${encodeURIComponent(p.name)}/files`,
				icon: "package",
				sub: p.latest ? `build #${p.latest.number}` : "not built yet",
			})),
		});
	}
	if (features.tunnel) {
		sections.push({
			id: "public-urls",
			title: "Public addresses",
			items: [
				{
					id: "tunnel",
					label: "Cloudflare Tunnel",
					onSelect: () => setUrls(true),
					icon: "tunnel",
					dot: tunnelKind(tunnel.data),
					sub: tunnelText(tunnel.data) || undefined,
					count: stacks.reduce((n, s) => n + s.publicHostnames.length, 0),
				},
			],
			footer: urls ? (
				<PublicUrlsDialog open onOpenChange={setUrls} stacks={stacks} />
			) : null,
		});
	}
	// Docker's own settings live in Settings for now (P-56): a link at the bottom of the sidebar, marked as leaving the app.
	sections.push({
		id: "settings",
		items: [
			{
				id: "settings",
				label: "Docker settings",
				href: "/settings/docker",
				icon: "settings",
				trail: "arrow-up-right",
				trailLabel: "Opens Settings",
			},
		],
	});
	return sections;
}

export const dockerNav: AppNav = {
	app: "docker",
	native: true,
	roots: [
		{ id: "stacks", label: "Stacks", href: "/docker", icon: "layers" },
		{
			id: "containers",
			label: "Containers",
			href: "/docker/containers",
			icon: "container",
		},
		{ id: "images", label: "Images", href: "/docker/images", icon: "package" },
		{
			id: "volumes",
			label: "Volumes",
			href: "/docker/volumes",
			icon: "database",
		},
		{
			id: "networks",
			label: "Networks",
			href: "/docker/networks",
			icon: "share-2",
		},
	],
	useCounts,
	useSidebar: useDockerSidebar,
};
