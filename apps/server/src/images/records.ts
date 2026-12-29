import type { VolumeInfo } from "@neo/host";
import {
	BoxId,
	ImageOrigin,
	ImageRef,
	ISO_UPLOAD,
	type IsoImage,
	IsoName,
	type JobView,
	MachineUuid,
	ReadyArch,
	ReadySystemId,
} from "@neo/shared";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/open.js";
import { diskImage, machineOrigin, readyList } from "../db/schema.js";
import { convertedRoom } from "./room.js";
import { CheckedImage } from "./staged.js";

// What neod knows about the disk images of the libraries, and which machine was made from which. Both only describe: an image without a
// row is "not checked yet", and a machine is a full copy, so its image can be deleted while it runs.

export type DiskImageRow = typeof diskImage.$inferSelect;
type Place = { box: BoxId; name: string };

const rowOf = (place: Place) =>
	and(eq(diskImage.box, place.box), eq(diskImage.name, place.name));

export function recordImage(
	db: Db,
	place: Place,
	checked: CheckedImage,
	from: { origin: ImageOrigin; sha256?: string | null },
	now: number,
): void {
	const values = {
		...place,
		format: checked.format,
		compressed: checked.compressed,
		virtualBytes: checked.virtualBytes,
		fileBytes: checked.fileBytes,
		sha256: from.sha256 ?? null,
		origin: from.origin.kind,
		originRef: from.origin.ref ?? null,
		makerDate: from.origin.makerDate ?? null,
		checkedAt: now,
		seenBytes: checked.seen.bytes,
		seenMtime: checked.seen.mtime,
	};
	db.insert(diskImage)
		.values(values)
		.onConflictDoUpdate({
			target: [diskImage.box, diskImage.name],
			set: values,
		})
		.run();
}

export function forgetImageRecord(db: Db, place: Place): void {
	db.delete(diskImage).where(rowOf(place)).run();
}

/** What was found in an image, while the file is still the one that was looked at. */
export function imageRecord(
	db: Db,
	box: BoxId,
	volume: Pick<VolumeInfo, "name" | "capacityBytes" | "mtime">,
): DiskImageRow | null {
	const row = db
		.select()
		.from(diskImage)
		.where(rowOf({ box, name: volume.name }))
		.get();
	return row &&
		row.seenBytes === volume.capacityBytes &&
		row.seenMtime === volume.mtime
		? row
		: null;
}

/** The fields of a library image that come from its record. */
export function describeImage(
	image: IsoImage,
	row: DiskImageRow | null,
): IsoImage {
	if (image.kind !== "disk-image") return image;
	if (!row) return { ...image, checked: false };
	return {
		...image,
		checked: true,
		...(row.format ? { format: row.format } : {}),
		compressed: row.compressed,
		fileBytes: row.fileBytes,
		...(row.virtualBytes ? { virtualBytes: row.virtualBytes } : {}),
		origin: {
			kind: row.origin,
			...(row.originRef ? { ref: row.originRef } : {}),
			...(row.makerDate ? { makerDate: row.makerDate } : {}),
		},
	};
}

/** The machines made from each image, by `<box>/<pool>/<name>`. A machine made before the file was there came from an earlier one. */
export function machinesFromImages(
	db: Db,
	machines: readonly { id: string; name: string }[],
): (box: BoxId, image: IsoImage) => IsoImage["usedBy"] {
	const names = new Map(machines.map((m) => [m.id, m.name]));
	const made = new Map<string, { machine: string; at: number }[]>();
	for (const row of db.select().from(machineOrigin).all()) {
		const machine = names.get(row.machineUuid);
		if (!machine) continue;
		const key = `${row.imageBox}/${row.imagePool}/${row.imageName}`;
		made.set(key, [...(made.get(key) ?? []), { machine, at: row.madeAt }]);
	}
	return (box, image) =>
		(made.get(`${box}/${image.pool}/${image.name}`) ?? [])
			.filter((m) => image.addedAt === null || m.at >= image.addedAt)
			.map((m) => ({ machine: m.machine, how: "source" as const }));
}

export function forgetMachineOrigin(db: Db, uuid: string): void {
	db.delete(machineOrigin).where(eq(machineOrigin.machineUuid, uuid)).run();
}

/** The time of the newest list of a ready system that neod has used. */
export const newestList = (
	db: Db,
	{ system, arch }: { system: ReadySystemId; arch: ReadyArch },
): number | undefined =>
	db
		.select()
		.from(readyList)
		.where(and(eq(readyList.system, system), eq(readyList.arch, arch)))
		.get()?.listAt;

const Fetched = z.object({ ready: ReadySystemId, arch: ReadyArch });
const FetchedResult = z.object({ listAt: z.number().int() });
function recordList(db: Db, params: unknown, result: unknown): void {
	const of = Fetched.safeParse(params);
	const said = FetchedResult.safeParse(result);
	if (!of.success || !said.success) return;
	const { ready: system, arch } = of.data;
	const { listAt } = said.data;
	if ((newestList(db, { system, arch }) ?? 0) >= listAt) return;
	db.insert(readyList)
		.values({ system, arch, listAt })
		.onConflictDoUpdate({
			target: [readyList.system, readyList.arch],
			set: { listAt },
		})
		.run();
}

const Added = z.object({
	name: IsoName,
	box: BoxId.optional(),
	origin: ImageOrigin.optional(),
});
const AddedResult = z.object({
	image: CheckedImage,
	sha256: z.string().optional(),
	makerDate: z.string().optional(),
});
const Created = z.object({
	uuid: MachineUuid,
	box: BoxId.optional(),
	source: z.object({
		kind: z.literal("import"),
		image: ImageRef,
		from: BoxId.optional(),
	}),
});

/** After a job that succeeded: keeps what it found in the image it added, or which image its machine was made from. */
export function recordAfterJob(
	db: Db,
	view: Pick<JobView, "kind" | "state" | "result">,
	params: unknown,
	now: number,
): void {
	if (view.state !== "succeeded") return;
	if (view.kind === "iso.download") recordList(db, params, view.result);
	if (
		view.kind === "iso.upload" ||
		view.kind === "iso.download" ||
		view.kind === "image.from-disk"
	) {
		const added = Added.safeParse(params);
		if (!added.success) return;
		const place = {
			box: added.data.box ?? ("local" as const),
			name: added.data.name,
		};
		const result = AddedResult.safeParse(view.result);
		// nothing was found out about the new file: what was known about an earlier one of that name is not about it
		if (!result.success) {
			forgetImageRecord(db, place);
			return;
		}
		const { image, sha256, makerDate } = result.data;
		recordImage(
			db,
			place,
			image,
			{
				origin: {
					...(added.data.origin ?? {
						kind: view.kind === "iso.upload" ? "upload" : "address",
					}),
					...(makerDate ? { makerDate } : {}),
				},
				sha256,
			},
			now,
		);
	} else if (view.kind === "machine.create") {
		const made = Created.safeParse(params);
		if (!made.success) return;
		const { source, uuid } = made.data;
		const values = {
			machineUuid: uuid,
			imageBox: source.from ?? made.data.box ?? "local",
			imagePool: source.image.pool,
			imageName: source.image.volume,
			madeAt: now,
		};
		db.insert(machineOrigin)
			.values(values)
			.onConflictDoUpdate({ target: machineOrigin.machineUuid, set: values })
			.run();
	}
}

/**
 * The room an import needs: `converted` for the converted file, `staging` for the copy of the image and that file, `all` with the disk in the pool on top (one file
 * system holds all three when the machine's disk stays on the system disk). An image nobody has checked, or a compressed one, is guessed
 * from the size libvirt tells.
 */
export function importRoom(
	volume: Pick<VolumeInfo, "name" | "capacityBytes">,
	record: Pick<DiskImageRow, "virtualBytes" | "fileBytes"> | null,
): { converted: number; staging: number; all: number } {
	if (!record?.virtualBytes) {
		const guess = Math.min(
			volume.capacityBytes * (/\.xz$/i.test(volume.name) ? 8 : 3),
			2 * ISO_UPLOAD.MAX_BYTES,
		);
		return {
			converted: Math.max(0, guess - volume.capacityBytes),
			staging: guess,
			all: guess,
		};
	}
	const converted = convertedRoom(record.virtualBytes, record.fileBytes);
	return {
		converted,
		staging: record.fileBytes + converted,
		all: record.fileBytes + 2 * converted,
	};
}
