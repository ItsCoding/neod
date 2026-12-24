import {
	type BackupItemKind,
	type BackupItemView,
	itemTag,
	NeoError,
	type RestorePointView,
} from "@neo/shared";
import { stackTag } from "../docker/restic.js";
import type { ItemsService } from "../items/service.js";

// Which snapshot a request means. The id of a snapshot never comes from the request: the request names an item and one of the item's
// own restore points, and the snapshot is looked up in what the item's driver says its points are (for a stack its `stack:<name>`
// snapshots, for a folder item or neo its `item:<id>` ones). A point of another item, or a made-up one, is "not part of this item".

export interface Snapshot {
	id: string;
	time: number;
	tags: string[];
	paths: string[];
	excludes: string[];
}

/** What the Browse, download, changes and restore of files need to read the snapshots of an item. */
export interface PointSource {
	items: Pick<ItemsService, "get" | "points">;
	/** The snapshots that carry a tag, newest first (the one repository's service). */
	snapshotsWithTag(tag: string): Promise<Snapshot[]>;
}

export interface ResolvedPoint {
	item: BackupItemView;
	kind: BackupItemKind;
	/** The full id of the snapshot, from the item's own points. */
	snapshotId: string;
	/** The newest point of the item: its point id and snapshot id (the same as `snapshotId` for the newest). */
	newest: {
		pointId: string;
		snapshotId: string;
		unnamed?: RestorePointView["unnamed"];
	} | null;
	/** A stack's: the volumes without a name of their own that the backup holds. */
	unnamed?: RestorePointView["unnamed"];
}

/** The kinds that have files to browse: a machine is restored whole. */
export function assertBrowsable(item: BackupItemView): void {
	if (item.kind === "machine")
		throw new NeoError(
			"INVALID",
			"A machine is restored whole; its backups cannot be browsed",
		);
}

export async function resolvePoint(
	src: Pick<PointSource, "items">,
	itemId: string,
	pointId: string,
): Promise<ResolvedPoint> {
	const item = src.items.get(itemId);
	assertBrowsable(item);
	const points = await src.items.points(itemId);
	const hit = points.find(
		(p) =>
			p.snapshotId !== null &&
			(p.pointId === pointId ||
				p.snapshotId === pointId ||
				(pointId.length >= 8 && p.snapshotId.startsWith(pointId))),
	);
	if (!hit?.snapshotId)
		throw new NeoError("NOT_FOUND", "That backup is not part of this item");
	const first = points.find((p) => p.snapshotId !== null);
	return {
		item,
		kind: item.kind,
		snapshotId: hit.snapshotId,
		newest: first?.snapshotId
			? {
					pointId: first.pointId,
					snapshotId: first.snapshotId,
					unnamed: first.unnamed,
				}
			: null,
		unnamed: hit.unnamed,
	};
}

/** The tag every snapshot of the item carries. */
export const tagOf = (item: BackupItemView): string =>
	item.kind === "stack" ? stackTag(item.name) : itemTag(item.id);

/** The snapshot's own facts (paths, tags, excludes), read from the repository by its id. */
export async function snapshotOf(
	src: PointSource,
	item: BackupItemView,
	snapshotId: string,
): Promise<Snapshot> {
	const snap = (await src.snapshotsWithTag(tagOf(item))).find(
		(s) => s.id === snapshotId,
	);
	if (!snap)
		throw new NeoError("NOT_FOUND", "That backup is not part of this item");
	return snap;
}
