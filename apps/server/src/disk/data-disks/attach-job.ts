import type { HelperClient } from "@neo/host";
import {
	DataDiskAttachResult,
	DataDiskEraseResult,
	DataDiskId,
	DataDiskName,
	DataDiskPeekResult,
	DataDiskStatus,
	DataFsUuid,
	DataSlot,
	DriveDevicePath,
	DriveDigest,
	DriveId,
	type MountName,
	NeoError,
} from "@neo/shared";
import { z } from "zod";
import { defineJob, type JobImpl } from "../../jobs/service.js";
import { keepHeader, NO_COPIES } from "./header-copy.js";
import type { DataDiskStore } from "./store.js";

// The job `disk.attach`: erases a drive when that is asked, then has the helper connect its file system at a place under
// /srv/disks, and marks the disk's row finished. It runs inside neo-server: a restart of neod would cut it off, so neod is
// not restarted while it runs. A set up that is cut off all the same (the server is switched off) leaves its row unfinished.

export const DiskAttachParams = z.strictObject({
	mode: z.enum(["erase", "keep"]),
	driveId: DriveId,
	expect: DriveDigest,
	/** The partition to keep, and its file system id; null for an erase, which makes both. */
	partition: DriveDevicePath.nullable(),
	uuid: DataFsUuid.nullable(),
	/** What the owner was told when they confirmed an erase. */
	holdsFiles: z.boolean(),
	slot: DataSlot,
	diskId: DataDiskId,
	name: DataDiskName,
	takeOver: z.boolean(),
	/**
	 * Set when this carries an earlier set up on that was not finished: its row is in the table already, with the file system
	 * id its unit would name (null when an erase was cut before it had one).
	 */
	earlier: z.strictObject({ fsUuid: DataFsUuid.nullable() }).nullable(),
});
export type DiskAttachParams = z.infer<typeof DiskAttachParams>;

const CHECK = "Checking the disk again";
const FILES = "Checking your files, nothing is changed";
const ERASE = "Erasing the disk";
const FORMAT = "Making it ready for files";
const PROTECT = "Protecting its place";
const CONNECT = "Connecting the disk";
const FOLDER = "Adding neod's folder";

const stepsOf = (mode: DiskAttachParams["mode"]): string[] =>
	mode === "erase"
		? [CHECK, ERASE, FORMAT, PROTECT, CONNECT, FOLDER]
		: [CHECK, FILES, PROTECT, CONNECT, FOLDER];

/** The step of the job for a step the helper says it is at. */
const HELPER_STEPS: Readonly<Record<string, string>> = {
	erase: ERASE,
	format: FORMAT,
	"check-files": FILES,
	protect: PROTECT,
	connect: CONNECT,
	folder: FOLDER,
};

/** Whether the helper still answers. It does not when the server is on its way down. */
const answers = (helper: HelperClient): Promise<boolean> =>
	helper.call("datadisk.status", {}).then(
		() => true,
		() => false,
	);

export interface DiskAttachJobDeps {
	helper: HelperClient;
	store: DataDiskStore;
	clock: () => number;
	/** The share that gets a copy of the header of an encrypted disk, or null. */
	headerShare: () => MountName | null;
}

export function createDiskAttachJob(
	deps: DiskAttachJobDeps,
): JobImpl<DiskAttachParams> {
	return defineJob({
		kind: "disk.attach",
		params: DiskAttachParams,
		inProcess: true,
		steps: (p) => stepsOf(p.mode),
		target: (p) => p.name,
		async run(ctx) {
			const p = ctx.params;
			ctx.uncancellable?.("The disk is being set up. This cannot be stopped.");
			const steps = stepsOf(p.mode);
			let at = 0;
			const move = (label: string) => {
				const next = steps.indexOf(label);
				if (next <= at) return;
				for (; at < next; at += 1) ctx.step(at, "done");
				ctx.step(at, "running");
				ctx.progress(null, label);
			};
			/** True once the helper says it erases: from then on the disk is not what it was. */
			let erasing = false;
			const onProgress = (progress: unknown) => {
				const step = (progress as { step?: unknown } | null)?.step;
				if (step === "erase" && !erasing) {
					erasing = true;
					// from here the drive is not what the row says: it is this set up's now
					deps.store.update(p.slot, {
						name: p.name,
						diskId: p.diskId,
						origin: "erased",
						driveId: p.driveId,
						fsType: null,
						fsUuid: null,
						encrypted: false,
						...NO_COPIES,
					});
					// its next recovery key is another one
					deps.store.keyOpen(p.slot);
				}
				const label = typeof step === "string" ? HELPER_STEPS[step] : undefined;
				if (label) move(label);
			};
			const call = async <T>(
				op: "datadisk.erase" | "datadisk.attach",
				args: unknown,
				schema: z.ZodType<T>,
			): Promise<T> =>
				schema.parse(
					await deps.helper.call(op, args as never, {
						signal: ctx.signal,
						onProgress,
					}),
				);
			/** Refuses to write over the marker of another disk that something of neod still names; the next try finds it by that. */
			const requireNotAnother = async (p: DiskAttachParams) => {
				const { uuid, marker } = DataDiskPeekResult.parse(
					await deps.helper.call("datadisk.peek", {
						driveId: p.driveId,
						expect: p.expect,
						partition: p.partition,
					}),
				);
				if (
					marker &&
					marker.fsUuid === uuid &&
					marker.diskId !== p.diskId &&
					deps.store.placesOf(marker.diskId).length > 0
				)
					throw new NeoError(
						"CONFLICT",
						"This is another disk that neod knows. Nothing on it was changed. Set it up once more.",
					);
			};
			ctx.step(0, "running");
			ctx.progress(null, CHECK);
			let erased = false;
			/** The helper says so: it depends on the system alone. */
			let encrypted = false;
			try {
				let target = {
					driveId: p.driveId,
					expect: p.expect,
					partition: p.partition,
					uuid: p.uuid,
				};
				// The unit an earlier try left goes first, or the helper holds the drive for a data disk. Nothing on the drive is
				// touched by that.
				if (p.earlier) {
					const { slots } = DataDiskStatus.parse(
						await deps.helper.call("datadisk.status", {}),
					);
					const unit = slots.find((s) => s.slot === p.slot);
					if (unit && unit.uuid === p.earlier.fsUuid) {
						await deps.helper.call("datadisk.detach", { slot: p.slot });
						// It held the disk, so nobody has looked at its marker yet (`DataDisks.attach`).
						if (p.mode === "keep") await requireNotAnother(p);
					}
				}
				if (p.mode === "erase") {
					const made = await call(
						"datadisk.erase",
						{
							driveId: p.driveId,
							expect: p.expect,
							slot: p.slot,
							holdsFiles: p.holdsFiles,
							label: "",
						},
						DataDiskEraseResult,
					);
					encrypted = made.encrypted;
					if (made.headerMissed)
						ctx.log(
							"neod could not keep a copy of the disk's header. It tries again when the disk is connected.",
						);
					target = made;
					erased = true;
				}
				const partition = DriveDevicePath.parse(target.partition);
				const uuid = DataFsUuid.parse(target.uuid);
				// the unit is about to name this file system
				deps.store.updateDurably(p.slot, {
					diskId: p.diskId,
					fsUuid: uuid,
					driveId: target.driveId,
					encrypted,
				});
				const result = await call(
					"datadisk.attach",
					{
						driveId: target.driveId,
						expect: target.expect,
						partition,
						uuid,
						slot: p.slot,
						diskId: p.diskId,
						takeOver: p.takeOver,
					},
					DataDiskAttachResult,
				);
				encrypted = result.encrypted;
				deps.store.update(p.slot, {
					name: p.name,
					origin: p.mode === "erase" ? "erased" : "kept",
					fsType: result.fsType,
					fsUuid: uuid,
					encrypted,
					driveId: target.driveId,
					removable: result.removable,
					finished: true,
					lastMountedAt: deps.clock(),
				});
			} catch (error) {
				// A set up that ended by itself and changed nothing leaves no row. One that was cut off, or that had begun to
				// erase, stays as "not finished". The signal is read last: neod may be told to stop while the helper is asked.
				const helperThere = await answers(deps.helper);
				if (
					!p.earlier &&
					!erasing &&
					!erased &&
					helperThere &&
					!ctx.signal.aborted
				)
					deps.store.remove(p.slot);
				ctx.step(at, "failed");
				if (erased)
					ctx.log("The disk is erased. It is not set up yet: try again.");
				throw error instanceof NeoError
					? error
					: new Error("The disk could not be set up");
			}
			if (encrypted) {
				const { left } = await keepHeader(deps, p.slot);
				if (left) ctx.log(left);
			}
			for (; at < steps.length; at += 1) ctx.step(at, "done");
			ctx.progress(100, "The disk is ready");
			return { slot: p.slot };
		},
	});
}
