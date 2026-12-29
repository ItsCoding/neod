import {
	type AttentionItem,
	type DataDiskState,
	dataDiskByHand,
} from "@neo/shared";
import { type DiskNow, ERRORS_TODO } from "./service.js";

// Home's items for data disks: one per disk, saying what is wrong and what waits for it. A disk that is ready, being set
// up or taken out by the owner has none, and neither has a removable one that nothing uses.

type Trouble = Exclude<DataDiskState, "ready" | "preparing" | "stopped">;

const TITLE: Record<Trouble, (name: string) => string> = {
	missing: (name) => `The disk ${name} is missing`,
	failed: (name) => `The disk ${name} could not be connected`,
	wrong: (name) => `Something else is at the place of the disk ${name}`,
	errors: (name) => `The disk ${name} had errors and cannot be used now`,
	"read-only": (name) => `The disk ${name} had errors and can only be read now`,
	"not-set-up": (name) => `The disk ${name} is not set up in this system`,
	unreadable: (name) => `The disk ${name} cannot be looked at`,
	"not-finished": (name) => `The disk ${name} was not set up to the end`,
};

const todo = (disk: DiskNow, waiting: number): string => {
	if (disk.state === "not-set-up")
		return "Run sudo neo disks repair on the server.";
	if (disk.state === "unreadable") return dataDiskByHand(disk.slot);
	if (disk.state === "not-finished")
		return "Set it up again, or take it off the list.";
	const apps =
		waiting === 0
			? ""
			: waiting === 1
				? "1 app waits for it. "
				: `${waiting} apps wait for it. `;
	if (disk.state === "errors")
		return `${apps}It can neither be read nor written. ${ERRORS_TODO}.`;
	if (disk.state === "read-only")
		return `${apps}Check the drive, then connect it again.`;
	return `${apps}Nothing is written elsewhere.`;
};

export function dataDiskAttention(
	disks: readonly DiskNow[],
	/** How many apps wait for the disk at each place. */
	waiting: ReadonlyMap<string, number>,
): AttentionItem[] {
	return disks.flatMap((disk) => {
		const { state } = disk;
		if (state === "ready" || state === "preparing" || state === "stopped")
			return [];
		if (disk.removable && !disk.used) return [];
		return [
			{
				id: `data-disk-${state}:${disk.slot}`,
				level: state === "not-finished" ? "warn" : "error",
				title: TITLE[state](disk.name),
				detail: todo(disk, waiting.get(disk.slot) ?? 0),
				href: "/disk/drives",
			},
		];
	});
}

/** Home's reminder for each encrypted disk whose recovery key nobody has said to have written down. Never the key. */
export function dataDiskKeyAttention(
	disks: readonly DiskNow[],
): AttentionItem[] {
	return disks
		.filter((disk) => disk.keyOpen)
		.map((disk) => ({
			id: `recovery-key:${disk.slot}`,
			level: "warn",
			title: `Write down the recovery key of the disk ${disk.name}`,
			detail:
				"Without it nobody can open the disk when this server breaks. The disk's card says how.",
			href: "/disk/drives",
		}));
}
