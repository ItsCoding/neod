import type { ReactNode } from "react";
import type { IconName } from "@/components/icons";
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
};

/** A reachability row that storage contributes (R-B3 hook of the block-storage add-on). */
export type StorageRow = {
	id: string;
	feature: FeatureId;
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

/** The hook of the block-storage add-on (R-B3): it appends its own row here; the plan calls it `storageRows`. */
export const storageRows: StorageRow[] = [
	{ id: "nas", feature: "settings.storage", useRow: useNasRow },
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
				.filter((row) => features?.includes(row.feature))
				.map((row) => (
					<Slot key={row.id} row={row} render={render} />
				))}
		</>
	);
}
