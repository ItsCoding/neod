import {
	type BoxId,
	DiskBoxInput,
	DiskCompareInput,
	DiskDelta,
	DiskHistoryEntry,
	DiskNodeInput,
	DiskNodeResult,
	DiskOwner,
	DiskOwnersInput,
	DiskRootInput,
	DiskScanInfo,
	DiskScanStartInput,
	DRIVE_PAGE_OLD_MESSAGE,
	DriveEjectInput,
	DriveEjectResult,
	DriveFormatInput,
	DriveFormatResult,
	DriveMountInput,
	DriveMountResult,
	DrivePartitionInput,
	DrivePartitionResult,
	DriveUnmountInput,
	DriveUnmountResult,
	Filesystem,
	JobId,
	ListedDriveList,
	NeoError,
	SystemMoveEraseArgs,
	SystemMoveEraseInput,
	SystemMoveErasePlan,
} from "@neo/shared";
import { z } from "zod";
import type { Context } from "../context.js";
import { compare } from "../disk/compare.js";
import { checkTypedName, driveActions } from "../disk/drive-actions.js";
import { listDrives } from "../disk/drives.js";
import type { DiskScanRow } from "../disk/store.js";
import { checkEraseInput, erasePlan } from "../disk/system-move.js";
import { driveKey } from "../diskuse/contract.js";
import { authedProcedure, criticalStep, router } from "../trpc.js";
import { audit, audited, auditRefused } from "./disk-audit.js";
import { dataDiskRouter } from "./disk-data.js";
import { dockerStoreRouter } from "./disk-docker.js";
import { driveHealthRouter } from "./disk-health.js";

const diskOf = (ctx: Context) => {
	const disk = ctx.services.disk;
	if (!disk) throw new NeoError("NOT_FOUND", "Not found");
	return disk;
};

/**
 * Before the password of a format or a partition: not while neod is being updated, and the typed phrase (the drive's name,
 * with `erase ` before it when the drive holds files).
 */
async function checkDriveWork(
	ctx: Context,
	input: { driveId: string; confirm: string; expect: string },
): Promise<void> {
	const blocked = ctx.services.disk?.data.refusal();
	if (blocked) throw new NeoError("CONFLICT", blocked);
	await checkTypedName(
		ctx.deps.host.helper,
		input.driveId,
		input.confirm,
		input.expect,
	);
}

/** `checkDriveWork`, with an audit row when it refuses; what was typed is not written. */
async function checkedDriveWork(
	ctx: Context,
	action: string,
	target: string,
	input: { driveId: string; confirm: string; expect: string },
): Promise<void> {
	try {
		await checkDriveWork(ctx, input);
	} catch (error) {
		auditRefused(ctx, action, target, { drive: input.driveId }, error);
		throw error;
	}
}

/** A format or a partition: neod is not updated or restarted while it runs. */
const whileWorking = <T>(ctx: Context, run: () => Promise<T>): Promise<T> =>
	ctx.services.disk?.data.hold(run) ?? run();

/**
 * A drive operation. Every one carries the layout digest of the drive the page showed (`expect`). A page from before the update (a
 * tab left open, a cached app bundle) sends none: it gets the sentence that says to reload, not zod's "Invalid input". Only a
 * missing digest is answered here; a malformed one is an ordinary input error. After `authedProcedure`, so nothing is told to a
 * caller that is not signed in.
 */
const driveProcedure = authedProcedure.use(async ({ getRawInput, next }) => {
	const raw = await getRawInput().catch(() => undefined);
	if (
		typeof raw === "object" &&
		raw !== null &&
		(raw as Record<string, unknown>).expect === undefined
	)
		throw new NeoError("INVALID", DRIVE_PAGE_OLD_MESSAGE);
	return next();
});

/** A scan row as the page gets it: no tree. */
const infoOf = (row: DiskScanRow): DiskScanInfo => ({ ...row });

/** The computer a question is about: this server when it names none. NOT_FOUND for a box there is not. */
const boxOf = (
	ctx: Context,
	input: { box?: BoxId | undefined } | undefined,
) => {
	const box = input?.box ?? "local";
	diskOf(ctx).service.assertKnown(box);
	return box;
};

const scanOf = (ctx: Context, id: number) => {
	const row = diskOf(ctx).store.get(id);
	if (!row) throw new NeoError("NOT_FOUND", "No such scan");
	return row;
};

/**
 * The Disk app (docs/superpowers/specs/2026-11-26-disk-app-design.md, 4). Every procedure needs a session; starting and stopping a
 * scan write an audit row. Nothing here changes a file: the app looks, and the answers carry names and sizes only.
 */
export const diskRouter = router({
	/** `disk.health.*`: the health of the drives. */
	health: driveHealthRouter,

	/** `disk.data.*`: the data disks. */
	data: dataDiskRouter,

	/** `disk.docker.*`: which disk Docker's images are on. */
	docker: dockerStoreRouter,

	/** The local file systems of a computer with their space, and the mounted NAS shares of this server. */
	filesystems: authedProcedure
		.input(DiskBoxInput.optional())
		.output(z.array(Filesystem))
		.query(({ ctx, input }) =>
			diskOf(ctx).service.filesystems(boxOf(ctx, input)),
		),

	/**
	 * The physical drives with their partitions, what uses each and whether it may be changed (Disk > Drives, read only). The page
	 * asks every 5 s while it is in front; the helper reads `lsblk` and the mount table each time. Each drive gets the key its
	 * health is kept under: a device name may be another drive's by the next look.
	 */
	drives: authedProcedure.output(ListedDriveList).query(async ({ ctx }) => {
		const list = await listDrives(ctx.deps.host.helper);
		return {
			...list,
			drives: list.drives.map((drive) => ({
				...drive,
				key: driveKey("local", drive.id),
			})),
		};
	}),

	/** The newest scan of a root that has a tree (null before the first one), without the tree. */
	latest: authedProcedure
		.input(DiskRootInput)
		.output(DiskScanInfo.nullable())
		.query(({ ctx, input }) => {
			const row = diskOf(ctx).store.latest(boxOf(ctx, input), input.root);
			return row ? infoOf(row) : null;
		}),

	/** The scans of a root that have a tree, newest first: what growth is measured against. */
	history: authedProcedure
		.input(DiskRootInput)
		.output(z.array(DiskHistoryEntry))
		.query(({ ctx, input }) =>
			diskOf(ctx).store.history(boxOf(ctx, input), input.root),
		),

	/** One folder of a scan with its children one level down, so the page never loads a whole tree. */
	node: authedProcedure
		.input(DiskNodeInput)
		.output(DiskNodeResult)
		.query(async ({ ctx, input }) => {
			const scan = scanOf(ctx, input.scanId);
			const node = await diskOf(ctx).store.subtree(
				input.scanId,
				input.path,
				input.depth,
			);
			if (!node)
				throw new NeoError(
					"NOT_FOUND",
					scan.state === "running" || scan.state === "failed"
						? "That scan has no result"
						: "That folder is not in the scan",
				);
			return { scan: infoOf(scan), node };
		}),

	/** What changed under a path between two scans of a root, the biggest change first. */
	compare: authedProcedure
		.input(DiskCompareInput)
		.output(z.array(DiskDelta))
		.query(async ({ ctx, input }) => {
			const store = diskOf(ctx).store;
			const from = scanOf(ctx, input.fromScanId);
			const to = scanOf(ctx, input.toScanId);
			// `/` is a root of every computer: what grew is asked of one of them
			if (from.box !== to.box || (input.box ?? from.box) !== from.box)
				throw new NeoError("INVALID", "Those scans are not of one computer");
			if (from.root !== input.root || to.root !== input.root)
				throw new NeoError("INVALID", "Those scans are not of that root");
			const [before, after] = await Promise.all([
				store.tree(from.id),
				store.tree(to.id),
			]);
			if (!before || !after)
				throw new NeoError("NOT_FOUND", "That scan has no result");
			return compare(before, after, input.path);
		}),

	/** Who uses each of up to 100 folders (Docker, a stack, a machine, neo), computed now. */
	owners: authedProcedure
		.input(DiskOwnersInput)
		.output(z.record(z.string(), z.array(DiskOwner)))
		.query(({ ctx, input }) =>
			diskOf(ctx).owners.of(boxOf(ctx, input), input.paths),
		),

	/**
	 * What the owner does to a drive (Disk > Drives): mount, unmount and eject a removable one, format and partition a changeable one.
	 * The helper does the work and judges the drive again as root. Format and partition are critical calls: the sign-in confirmation
	 * of `auth.confirm` (an API token or an Assistant run never passes) and the phrase typed by hand (`confirm`,
	 * `erasePhrase`). Every call is audited, the refused ones too.
	 */
	drive: router({
		mount: driveProcedure
			.input(DriveMountInput)
			.output(DriveMountResult)
			.mutation(({ ctx, input }) =>
				audited(
					ctx,
					"disk.drive.mount",
					input.partition,
					{ drive: input.driveId },
					() => driveActions(ctx.deps.host.helper).mount(input),
				),
			),

		unmount: driveProcedure
			.input(DriveUnmountInput)
			.output(DriveUnmountResult)
			.mutation(({ ctx, input }) =>
				audited(
					ctx,
					"disk.drive.unmount",
					input.partition,
					{ drive: input.driveId },
					() => driveActions(ctx.deps.host.helper).unmount(input),
				),
			),

		eject: driveProcedure
			.input(DriveEjectInput)
			.output(DriveEjectResult)
			.mutation(({ ctx, input }) =>
				audited(ctx, "disk.drive.eject", input.driveId, {}, () =>
					driveActions(ctx.deps.host.helper).eject(input),
				),
			),

		// The typed phrase is judged first, then the confirmation is spent: a typo does not use up the owner's sign-in.
		format: driveProcedure
			.input(DriveFormatInput)
			.use(async ({ ctx, input, next }) => {
				await checkedDriveWork(ctx, "disk.drive.format", input.target, input);
				return next();
			})
			.use(criticalStep)
			.output(DriveFormatResult)
			.mutation(({ ctx, input }) =>
				audited(
					ctx,
					"disk.drive.format",
					input.target,
					{ drive: input.driveId, fs: input.fs, label: input.label },
					() =>
						whileWorking(ctx, () =>
							driveActions(ctx.deps.host.helper).format(input),
						),
				),
			),

		partition: driveProcedure
			.input(DrivePartitionInput)
			.use(async ({ ctx, input, next }) => {
				await checkedDriveWork(
					ctx,
					"disk.drive.partition",
					input.driveId,
					input,
				);
				return next();
			})
			.use(criticalStep)
			.output(DrivePartitionResult)
			.mutation(({ ctx, input }) =>
				audited(
					ctx,
					"disk.drive.partition",
					input.driveId,
					{
						table: input.table,
						parts: input.parts.map((p) => ({
							size: p.sizeBytes,
							fs: p.fs,
							label: p.label,
						})),
					},
					() =>
						whileWorking(ctx, () =>
							driveActions(ctx.deps.host.helper).partition(input),
						),
				),
			),
	}),

	/**
	 * The old system disk after a move (install/tools/system-move/). `plan` says which erase methods would be tried (the helper reads
	 * the record and the drives again and refuses what is not the old disk after its keep period). `erase` is a critical call: the
	 * sign-in confirmation (an API token or an Assistant run never passes) and the device name typed by hand. It starts the job
	 * `system-move.erase` (hours on a big disk; the page follows it) and is audited, the refused ones too.
	 */
	systemMove: router({
		plan: authedProcedure
			.input(SystemMoveEraseArgs)
			.output(SystemMoveErasePlan)
			.query(({ ctx, input }) => erasePlan(ctx.deps.host.helper, input)),

		erase: driveProcedure
			.input(SystemMoveEraseInput)
			.use(async ({ ctx, input, next }) => {
				await checkEraseInput(ctx.deps.host.helper, input);
				return next();
			})
			.use(criticalStep)
			.output(z.object({ jobId: JobId }))
			.mutation(({ ctx, input }) =>
				audited(
					ctx,
					"disk.systemMove.erase",
					input.driveId,
					{ serial: input.serial },
					async () => {
						// The helper judges the record, the date and the identity now, so a refusal is an answer here and not a failed job.
						await erasePlan(ctx.deps.host.helper, input);
						if (
							ctx.services.jobs.list({
								active: true,
								kind: "system-move.erase",
							}).length > 0
						)
							throw new NeoError(
								"CONFLICT",
								"The old system disk is being erased already",
							);
						const job = await ctx.services.jobs.start("system-move.erase", {
							driveId: input.driveId,
							serial: input.serial,
							tableId: input.tableId,
						});
						return { jobId: job.id as JobId };
					},
				),
			),
	}),

	scan: router({
		/** "Scan now" (no root: every local file system of the computer) or "Scan this share" (one mounted NAS share). */
		start: authedProcedure
			.input(DiskScanStartInput)
			.output(z.object({ jobId: JobId }))
			.mutation(async ({ ctx, input }) => {
				const box = boxOf(ctx, input);
				const { jobId } = await diskOf(ctx).service.startScan(input);
				audit(ctx, "disk.scan.start", input.root ?? "all", {
					job: jobId,
					...(box === "local" ? {} : { box }),
				});
				return { jobId: jobId as JobId };
			}),

		stop: authedProcedure
			.input(DiskBoxInput.optional())
			.output(z.object({ ok: z.literal(true) }))
			.mutation(async ({ ctx, input }) => {
				const box = boxOf(ctx, input);
				await diskOf(ctx).service.stopScan(box);
				audit(
					ctx,
					"disk.scan.stop",
					"all",
					...(box === "local" ? [] : [{ box }]),
				);
				return { ok: true as const };
			}),

		/** The scan of a computer that runs now and, for every root, how its last run ended. */
		status: authedProcedure
			.input(DiskBoxInput.optional())
			.query(async ({ ctx, input }) => {
				const status = await diskOf(ctx).service.status(boxOf(ctx, input));
				return {
					running: status.running,
					others: status.others,
					box: status.box,
					roots: status.roots.map((r) => ({
						root: r.root,
						kind: r.kind,
						last: r.last ? infoOf(r.last) : null,
					})),
				};
			}),
	}),
});
