import type { DataDiskView } from "@neo/shared";
import type { ReactNode } from "react";
import type { IconName } from "@/components/icons";
import { mayOpen } from "@/features/access/model";
import { useAccess } from "@/features/access/useAccess";
import { useDataDisks } from "@/features/disk/data-disks/queries";
import { useDriveHealth } from "@/features/disk/drives/health-queries";
import { formatBytes } from "@/features/machines/format";
import { useFeatures } from "@/lib/features";
import type { FeatureId } from "@/lib/trpc";
import { useMounts } from "./queries";

/** One line of Home > Reachability (the props of its row component). */
export type ReachabilityRow = {
	icon: IconName;
	title: string;
	sub: string;
	value: string;
	copy?: boolean;
	tone?: "warn";
	/** The value is a link to the page it is about. */
	href?: string;
};

/** A reachability row that storage contributes (R-B3 hook of the block-storage add-on). */
export type StorageRow = {
	id: string;
	/** Left out: always there. */
	feature?: FeatureId;
	useRow(): ReachabilityRow | null;
};

/** The NAS: how many shares answer, or that one does not. Null when none is set up. */
export function useNasRow(): ReachabilityRow | null {
	const mounts = useMounts().data?.filter((m) => !m.foreign) ?? [];
	if (mounts.length === 0) return null;
	const down = mounts.filter(
		(m) => m.status.state === "stalled" || m.status.state === "failed",
	);
	const up = mounts.filter((m) => m.status.state === "mounted");
	if (down.length > 0)
		return {
			icon: "hard-drive",
			title: "NAS",
			sub: `${down.map((m) => m.spec.name).join(", ")} not answering`,
			value: "Not reachable",
			tone: "warn",
		};
	const free = up.reduce((sum, m) => sum + (m.status.freeBytes ?? 0), 0);
	return {
		icon: "hard-drive",
		title: "NAS",
		sub: `${up.length} of ${mounts.length} share${mounts.length === 1 ? "" : "s"} mounted`,
		value: up.length > 0 ? `${formatBytes(free)} free` : "Not mounted",
		...(up.length === 0 ? { tone: "warn" as const } : {}),
	};
}

const drivesOf = (n: number) => `${n} ${n === 1 ? "drive" : "drives"}`;

/**
 * The drives of every computer (Disk > Drives): how many, or how many are failing or warned about. Null while none is known,
 * and on a network that may not see the Disk app: a hidden app would refuse the read, and the refusal is audited.
 */
export function useDrivesRow(): ReachabilityRow | null {
	const levels = useAccess()?.levels;
	const drives = useDriveHealth({ enabled: mayOpen(levels, "disk") }).data
		?.drives;
	if (!drives || drives.length === 0) return null;
	const failing = drives.filter((d) => d.health === "failing").length;
	const warned = drives.filter((d) => d.health === "warning");
	const boxes = new Set(drives.map((d) => d.box)).size;
	const row = {
		icon: "hard-drive" as const,
		title: "Drives",
		href: "/disk/drives",
	};
	if (failing > 0)
		return {
			...row,
			sub: `${drivesOf(failing)} failing`,
			value: "Failing",
			tone: "warn",
		};
	if (warned.length > 0)
		return {
			...row,
			sub: warned.every((d) => d.shortLife)
				? `${drivesOf(warned.length)} ${warned.length === 1 ? "lasts" : "last"} less than a year`
				: `${drivesOf(warned.length)} with a warning`,
			value: "Warning",
			tone: "warn",
		};
	return {
		...row,
		sub: `${drivesOf(drives.length)}${boxes > 1 ? ` on ${boxes} boxes` : ""}`,
		value: drives.every((d) => d.health === "nodata")
			? "No health data"
			: "Healthy",
	};
}

/** What is wrong with a data disk, in the words of the row; a disk that is fine, on its way or stopped by the owner has none. */
const DATA_DISK_TROUBLE: Partial<Record<DataDiskView["state"], string>> = {
	missing: "Missing",
	failed: "Not connected",
	wrong: "Another disk is there",
	errors: "Has errors",
	"not-set-up": "Not set up",
	unreadable: "Cannot be read",
	"read-only": "Read only",
	"not-finished": "Not finished",
};

/** The data disks: how much is free on them, or the first one with a problem. Null on a server without one. */
export function useDataDisksRow(): ReachabilityRow | null {
	const disks = useDataDisks().data?.disks;
	if (!disks || disks.length === 0) return null;
	const row = {
		icon: "archive" as const,
		title: "Data disks",
		href: "/disk/drives",
	};
	const order = Object.keys(DATA_DISK_TROUBLE);
	const bad = disks
		.filter((d) => DATA_DISK_TROUBLE[d.state])
		.sort((a, b) => order.indexOf(a.state) - order.indexOf(b.state));
	const worst = bad[0];
	if (worst)
		return {
			...row,
			sub:
				bad.length > 1
					? `${worst.name} and ${bad.length - 1} more`
					: worst.name,
			value: DATA_DISK_TROUBLE[worst.state] as string,
			tone: "warn",
		};
	const ready = disks.filter((d) => d.state === "ready");
	return {
		...row,
		sub:
			disks.length === 1 && disks[0]
				? disks[0].name
				: `${ready.length} of ${disks.length} connected`,
		value:
			ready.length > 0
				? `${formatBytes(ready.reduce((sum, d) => sum + (d.freeBytes ?? 0), 0))} free`
				: disks.some((d) => d.state === "preparing")
					? "Being set up"
					: "Stopped",
	};
}

/** The hook of the block-storage add-on (R-B3): it appends its own row here; the plan calls it `storageRows`. */
export const storageRows: StorageRow[] = [
	{ id: "nas", feature: "settings.storage", useRow: useNasRow },
	{ id: "drives", useRow: useDrivesRow },
	{ id: "data-disks", useRow: useDataDisksRow },
];

function Slot({
	row,
	render,
}: {
	row: StorageRow;
	render: (row: ReachabilityRow & { id: string }) => ReactNode;
}) {
	const value = row.useRow();
	return value ? <>{render({ id: row.id, ...value })}</> : null;
}

/**
 * The storage rows of Home > Reachability, for the features that are on. `ReachabilityCard` renders it with its own
 * row component: `<StorageReachabilityRows render={(r) => <Row key={r.id} {...r} />} />`.
 */
export function StorageReachabilityRows({
	render,
	rows = storageRows,
}: {
	render: (row: ReachabilityRow & { id: string }) => ReactNode;
	rows?: StorageRow[];
}) {
	const features = useFeatures();
	return (
		<>
			{rows
				.filter((row) => !row.feature || features?.includes(row.feature))
				.map((row) => (
					<Slot key={row.id} row={row} render={render} />
				))}
		</>
	);
}
