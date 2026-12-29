import type { HelperClient, VmDriver } from "@neo/host";
import { type DataDiskState, NeoError } from "@neo/shared";
import { type DiskWork, MachinePlaces } from "./places.js";

// Two data disks for the tests, which come and go as a test says.

type Slot = "disk1" | "disk2";
export type RigDisks = Record<
	Slot,
	{
		state: DataDiskState;
		name: string;
		files: boolean;
		/** What the last look found, when that was before the disk became what it is now. */
		seen?: DataDiskState;
	}
>;

export const rigDisks = (): RigDisks => ({
	disk1: { state: "ready", name: "Films", files: false },
	disk2: { state: "ready", name: "Games", files: false },
});

/** The helper's answer to the folder for machines; any other operation is none of this. */
export const folderHelper = (disks: RigDisks): Pick<HelperClient, "call"> =>
	({
		call: async (_op: string, args: { slot: Slot }) => {
			disks[args.slot].files = true;
			return { ok: true };
		},
	}) as unknown as Pick<HelperClient, "call">;

/** What the server knows of these two disks. */
export function rigDataDisks(disks: RigDisks) {
	const row = (slot: Slot) => ({
		slot,
		name: disks[slot].name,
		state: disks[slot].state,
		removable: false,
		used: false,
		keyOpen: false,
		readyAt: 0,
	});
	return {
		async ensureMounted(slot: string) {
			const at = disks[slot as Slot];
			if (at?.state !== "ready")
				throw new NeoError(
					"UNAVAILABLE",
					`The disk ${at?.name ?? slot} is not connected`,
				);
			return `/srv/disks/${slot}`;
		},
		seenNow: () =>
			(["disk1", "disk2"] as const).map((slot) => ({
				...row(slot),
				state: disks[slot].seen ?? disks[slot].state,
			})),
		lookAt: async (slot: string) => row(slot as Slot),
		list: async () => ({
			disks: (["disk1", "disk2"] as const).map((slot) => ({
				...row(slot),
				path: `/srv/disks/${slot}`,
				fsType: "ext4" as const,
				encrypted: false,
				locked: false,
				headerCopies: null,
				recoveryKey: null,
				jobId: null,
				connecting: false,
				diskId: "a".repeat(32),
				comesBack: true,
				driveId: null,
				totalBytes: 1000,
				freeBytes: 600,
				lastMountedAt: null,
			})),
		}),
	};
}

export function rigPlaces(
	driver: VmDriver,
	disks: RigDisks,
	opts: {
		helper?: Pick<HelperClient, "call">;
		work?: () => DiskWork[];
		startAgain?: (name: string) => Promise<void>;
		say?: (name: string, level: "info" | "warn", text: string) => void;
		clock?: () => number;
	} = {},
): MachinePlaces {
	return new MachinePlaces({
		driver,
		helper: opts.helper ?? folderHelper(disks),
		disks: () => rigDataDisks(disks),
		work: opts.work ?? (() => []),
		...(opts.startAgain ? { startAgain: opts.startAgain } : {}),
		...(opts.say ? { say: opts.say } : {}),
		...(opts.clock ? { clock: opts.clock } : {}),
		onError: () => {},
	});
}
