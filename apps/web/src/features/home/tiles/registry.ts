import type { TileConfig, TileKind, TileSize } from "@neo/shared";
import type { ReactElement, ReactNode } from "react";
import type { IconName } from "@/components/icons";
import type { FeatureId } from "@/lib/trpc";
import { assistantTile } from "./AssistantTile";
import { attentionTile } from "./AttentionTile";
import { backupsTile } from "./BackupsTile";
import { clockTile } from "./ClockTile";
import { connectionsTile } from "./ConnectionsTile";
import { cpuTile } from "./CpuTile";
import { diskIoTile } from "./DiskIoTile";
import { disksTile } from "./DisksTile";
import { dropTile } from "./DropTile";
import { hardwareTile } from "./HardwareTile";
import { machinesTile } from "./MachinesTile";
import { memoryTile } from "./MemoryTile";
import { networkDevicesTile } from "./NetworkDevicesTile";
import { networkGlobeTile } from "./NetworkGlobeTile";
import { networkTile } from "./NetworkTile";
import { notesTile } from "./NotesTile";
import { publishedAppsTile } from "./PublishedAppsTile";
import { quickActionsTile } from "./QuickActionsTile";
import { reachabilityTile } from "./ReachabilityTile";
import { recentEventsTile } from "./RecentEventsTile";
import { sessionsTile } from "./SessionsTile";
import { speedTestTile } from "./SpeedTestTile";
import { stacksTile } from "./StacksTile";
import { systemInfoTile } from "./SystemInfoTile";
import { tailscaleTile } from "./TailscaleTile";
import { todayTile } from "./TodayTile";
import { topContainersTile } from "./TopContainersTile";
import { topProcessesTile } from "./TopProcessesTile";
import { topTalkersTile } from "./TopTalkersTile";
import { trafficTile } from "./TrafficTile";
import { updatesTile } from "./UpdatesTile";
import { webAppsTile } from "./WebAppsTile";

/** What a tile's component is given. `size` is what it adapts its content to; `editing` is the grid's edit mode. */
export type TileProps = {
	size: TileSize;
	config: TileConfig | undefined;
	editing: boolean;
};

/** The sheet of a tile that needs a choice (which note, which actions): opened when the tile is added and from "Change…". */
export type ConfigSheet = (props: {
	config: TileConfig | undefined;
	onSave: (config: TileConfig) => void;
	onClose: () => void;
}) => ReactNode;

/** Something the owner has to turn on before a tile can work (network traffic is opt-in): the gallery lists the tile with `reason`. */
export type TileNeed = {
	reason: string;
	href: string;
	linkLabel?: string;
};

export interface TileDef {
	kind: TileKind;
	title: string;
	/** What the tile shows, in one line. */
	blurb: string;
	icon: IconName;
	/** The sizes the tile supports, default first in `defaultSize`. */
	sizes: readonly TileSize[];
	defaultSize: TileSize;
	/** The tile needs this feature on the host; without it the gallery lists the tile as unavailable. */
	feature?: FeatureId;
	/** The gallery's reason when `feature` is off ("Needs the Notes app, which is off on this host."). */
	featureOff?: string;
	/**
	 * A hook for what the owner can still turn on (network traffic): a tile with a need is listed in the gallery with its reason and
	 * cannot be added; one already on the grid shows its own off state. Must always call the same hooks.
	 */
	useNeeds?: () => TileNeed | null;
	/** What the gallery's preview shows for a tile that needs a choice (the sample actions of Quick actions). */
	previewConfig?: TileConfig;
	/**
	 * The tile stays drawn and in reach whatever happens around it: it is never swapped for a placeholder while its window is not
	 * in front, and never dimmed or made inert while the host does not answer.
	 */
	alwaysLive?: boolean;
	component: (props: TileProps) => ReactElement | null;
	/** The page the whole tile opens (a row inside the tile opens its own page). */
	open: (config: TileConfig | undefined) => string | null;
	/** A hook form of `open`, for a target that depends on live state (Network › Traffic, or Connectivity while traffic is off). */
	useOpen?: (config: TileConfig | undefined) => string | null;
	configure?: ConfigSheet;
}

const tiles = new Map<TileKind, TileDef>();

/** Registers a tile kind: a tile is its own file (a `TileDef`), a `registerTile` line below, and its kind in `@neo/shared` (`home-layout.ts`). */
export function registerTile(def: TileDef): void {
	tiles.set(def.kind, def);
}

export function tileDef(kind: TileKind): TileDef | undefined {
	return tiles.get(kind);
}

/** Every registered tile, in registration order. */
export function allTiles(): TileDef[] {
	return [...tiles.values()];
}

// ---- the base set, in the order of the default layout. A new tile is one file with a `TileDef`, one line here and one in its group. ----
registerTile(attentionTile);
registerTile(cpuTile);
registerTile(memoryTile);
registerTile(diskIoTile);
registerTile(networkTile);
registerTile(machinesTile);
registerTile(stacksTile);
registerTile(backupsTile);
registerTile(reachabilityTile);
registerTile(disksTile);
registerTile(recentEventsTile);

// ---- the gallery set, in the order of spec 2026-12-15 section 7 ----
registerTile(topProcessesTile);
registerTile(topContainersTile);
registerTile(hardwareTile);
registerTile(speedTestTile);
registerTile(networkDevicesTile);
registerTile(updatesTile);
registerTile(publishedAppsTile);
registerTile(sessionsTile);
registerTile(tailscaleTile);
registerTile(notesTile);
registerTile(todayTile);
registerTile(dropTile);
registerTile(assistantTile);
registerTile(quickActionsTile);
registerTile(webAppsTile);
registerTile(systemInfoTile);
registerTile(clockTile);
registerTile(networkGlobeTile);
registerTile(connectionsTile);
registerTile(trafficTile);
registerTile(topTalkersTile);

/** The groups of the Add tile panel, in its order. */
export const TILE_GROUPS: readonly {
	title: string;
	tiles: readonly TileDef[];
}[] = [
	{
		title: "This computer",
		tiles: [
			cpuTile,
			memoryTile,
			diskIoTile,
			networkTile,
			disksTile,
			hardwareTile,
			systemInfoTile,
			clockTile,
			topProcessesTile,
		],
	},
	{
		title: "Machines and Docker",
		tiles: [machinesTile, stacksTile, topContainersTile, publishedAppsTile],
	},
	{
		title: "Network",
		tiles: [
			reachabilityTile,
			networkDevicesTile,
			tailscaleTile,
			speedTestTile,
			networkGlobeTile,
			connectionsTile,
			trafficTile,
			topTalkersTile,
		],
	},
	{
		title: "Safety",
		tiles: [
			attentionTile,
			backupsTile,
			updatesTile,
			sessionsTile,
			recentEventsTile,
		],
	},
	{
		title: "Yours",
		tiles: [
			notesTile,
			todayTile,
			dropTile,
			assistantTile,
			quickActionsTile,
			webAppsTile,
		],
	},
];
