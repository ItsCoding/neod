import { randomUUID } from "node:crypto";
import { unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { assertNameFreeOn, vmOn } from "@neo/host";
import {
	type BoxId,
	isVmDiskPool,
	NeoError,
	placeOfPool,
	RestoreInput,
	type VmPoolName,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import { machineFirstStart } from "../db/schema.js";
import { FIRMWARE_KEY_FILE } from "../jobs/kinds/vm-backup.js";
import { isFinal } from "../jobs/store.js";
import { holdUntilEnded } from "../machines/create-claims.js";
import { boxNeed, poolNeed } from "../machines/guard.js";
import { assertPlaceOnBox } from "../machines/places.js";
import type { BackupService } from "./engine.js";
import { backupFirmwareKey, keyFingerprint } from "./key.js";
import { MANIFEST_FILE, parseManifestText, readManifest } from "./manifest.js";
import { VM_SOURCE } from "./vm-restic.js";

const GB = 2 ** 30;

export interface RestoreStarted {
	jobId: string;
	/** The machine that is made, or the one that is replaced. */
	name: string;
	/** The box it is made or replaced on. */
	box: BoxId;
	firmware: "restore" | "fresh";
}

/**
 * Starts a restore (4.3c). Everything that can be refused is refused here, before any change: the backup must be a
 * finished one whose folder is on its share, its pools must be active, a key mismatch of sealed firmware is a CONFLICT,
 * a restore over a machine needs the typed name, a stopped machine, and no snapshots (they belong to the disks that are
 * replaced). The machine is held (a new name reserved) until the job's unit has ended.
 */
export async function startRestore(
	engine: BackupService,
	raw: RestoreInput,
): Promise<RestoreStarted> {
	const input = RestoreInput.parse(raw);
	const { machines, jobs } = engine.deps;
	const restic = await engine.snapshotOf(input.backupId);
	const folder = restic ? null : await engine.dirOf(input.backupId);
	const row = (restic?.row ?? folder?.row) as NonNullable<typeof folder>["row"];
	if (row.state !== "succeeded")
		throw new NeoError("CONFLICT", "Only a finished backup can be restored");
	// A snapshot's manifest is read out of the repository (a small file); a folder's from the share.
	const manifest =
		restic && engine.deps.restic
			? parseManifestText(
					await engine.deps.restic.dump(
						restic.snapshotId,
						`${VM_SOURCE}/${MANIFEST_FILE}`,
						restic.repo,
					),
				)
			: await readManifest((folder as NonNullable<typeof folder>).dir);
	if (manifest.machine.uuid !== row.machineUuid)
		throw new NeoError(
			"INVALID",
			"The backup does not belong to the machine it is listed under",
		);

	// A backup with sealed firmware needs this install's key; a restore with a fresh TPM does not.
	const dataKey = engine.deps.dataKey;
	const wantsFirmware =
		input.firmware === "restore" &&
		(manifest.nvram !== null || manifest.tpm !== null);
	if (wantsFirmware && manifest.firmwareEncrypted) {
		if (!dataKey || keyFingerprint(dataKey) !== manifest.keyFingerprint)
			throw new NeoError(
				"CONFLICT",
				"This backup's UEFI and TPM state was encrypted with another neod key; restore the key file or its recovery code, or restore with a fresh TPM",
			);
	}

	// Where the machine goes: a new one on the box the owner chose (the box of the machine of the backup when the machine is still
	// there, else this server); an existing one is only replaced on the box it is on, so the box of a replace is that machine's.
	const original = machines.list().find((m) => m.id === manifest.machine.uuid);
	// A move of this machine that is not over (the job or the recovery is at it, or its job is gone) acts on the same disks, definition
	// and UEFI and TPM files: nothing is restored over it until the move is finished, undone or settled.
	const assertMoveClosed = (name: string) => {
		const open = machines.originals.get(manifest.machine.uuid);
		if (open && open.state !== "kept")
			throw new NeoError(
				"CONFLICT",
				// a box that is gone for good never lets the move finish: a new machine under another name can always be made
				`The move of ${name} to another box is not finished yet. Wait until it is, or settle it on Home, and restore after that, or restore the backup as a new machine under another name`,
			);
	};
	// Both are asked before the list is believed: while a move is under way the machine can be on neither box for a moment, or not be
	// in the list again yet, and "it no longer exists, restore it as a new machine" would be wrong advice then.
	if (input.mode === "overwrite") {
		const name =
			original?.name ??
			machines.originals.get(manifest.machine.uuid)?.name ??
			manifest.machine.name;
		machines.assertNotBusy(name);
		assertMoveClosed(name);
	}
	const box: BoxId =
		input.mode === "overwrite"
			? (original?.box ?? "local")
			: // left out: where the machine of the backup lives, but never a box that is away (nothing can be restored there)
				(input.box ?? (original?.offline ? "local" : original?.box) ?? "local");
	if (input.mode === "overwrite" && input.box && input.box !== box)
		throw new NeoError(
			"INVALID",
			`${original?.name ?? "The machine"} is on ${engine.boxLabel(box)}: it can only be replaced there. Restore as a new machine to put it on another box`,
		);
	if (original?.offline && input.mode === "overwrite")
		throw new NeoError(
			"UNAVAILABLE",
			`${original.name} is on ${engine.boxLabel(box)}, which is away right now`,
		);
	const where = box === "local" ? "this server" : engine.boxLabel(box);
	// A box that is not there (not adopted, removed) is not a place; one that is away answers UNAVAILABLE below.
	const target = vmOn(machines.driver, box);
	// The pools the disks go to must be active before anything is written.
	// A disk that lay on a data disk goes back there, or to the system disk when that data disk is not there now: a backup can always
	// be restored. A place the owner chose is used or refused.
	const poolOf = new Map<string, VmPoolName>();
	for (const disk of manifest.disks) {
		const chosen = input.diskPool?.[disk.target];
		const pool = chosen ?? disk.pool;
		if (!isVmDiskPool(pool))
			throw new NeoError(
				"INVALID",
				`Disks cannot be restored into the pool ${pool}`,
			);
		const place = placeOfPool(pool) ?? "system";
		if (chosen) assertPlaceOnBox(place, box);
		const there =
			box === "local"
				? await machines.places.ready(place).catch((error) => {
						if (chosen) throw error;
						return "neo-vms" as const;
					})
				: "neo-vms";
		poolOf.set(disk.target, there);
	}
	const pools = await target.pools({ refresh: true });
	for (const pool of new Set(poolOf.values())) {
		if (!pools.find((p) => p.name === pool)?.active)
			throw new NeoError(
				"UNAVAILABLE",
				`The storage pool ${pool} is not available`,
			);
	}

	/** What the job must not take from the backup: the system disk in place of a data disk that is not there. */
	const elsewhere = {
		...input.diskPool,
		...Object.fromEntries(
			manifest.disks
				.filter((d) => d.pool !== "neo-vms")
				.map((d) => [d.target, poolOf.get(d.target) ?? "neo-vms"]),
		),
	};

	let name: string;
	let uuid: string;
	let release: () => void;
	let keepOldDisks = false;
	if (input.mode === "new") {
		name = input.name;
		uuid = randomUUID();
		if (await machines.driver.get(name))
			throw new NeoError("CONFLICT", `A machine named ${name} already exists`);
		// the other box too, also while it is away (its last list counts)
		await assertNameFreeOn(machines.driver, name, box);
		if (machines.isReserved(name))
			throw new NeoError(
				"CONFLICT",
				`The name ${name} is being used by another job`,
			);
		release = machines.reserveName(name);
	} else {
		const machine = original;
		if (!machine)
			throw new NeoError(
				"NOT_FOUND",
				"The machine of this backup no longer exists; restore it as a new machine",
			);
		if (input.confirmName !== machine.name)
			throw new NeoError("INVALID", "Type the machine's name to confirm");
		const detail = await machines.driver.get(machine.name);
		if (!detail)
			throw new NeoError(
				"NOT_FOUND",
				"The machine of this backup no longer exists",
			);
		if (detail.state !== "stopped")
			throw new NeoError(
				"CONFLICT",
				`Shut down ${machine.name} before restoring over it`,
			);
		if (detail.snapshotCount > 0)
			throw new NeoError(
				"CONFLICT",
				`${machine.name} has snapshots, which belong to the disks that are replaced. Delete them first, or restore as a new machine`,
			);
		name = machine.name;
		uuid = machine.id;
		// The safety copy: the replaced disks stay in the pool until the owner deletes them.
		keepOldDisks = input.safetySnapshot;
		release = await machines.hold(name, "restore", machine.box ?? "local");
		// asked again under the hold: a move may have started since the check above
		try {
			assertMoveClosed(name);
		} catch (error) {
			release();
			throw error;
		}
		// An earlier restore of this machine that did not finish its UEFI and TPM state is worked off now, under this hold and before a
		// disk is copied: finished by the facts, let go when its Home item waits for the owner (restoring again is that answer), or
		// this restore is refused at once (m-3).
		try {
			await engine.finishFirmwareBefore(box, { name, uuid });
		} catch (error) {
			release();
			throw error;
		}
	}
	let unspace: () => void = () => {};
	// The disks in the pool, plus the job's own copy of the largest one while it is checked and uploaded (it is deleted
	// right after): asked of the staging folder's file system when neo knows it (the guard shares the room of places on
	// one file system), else of the pool.
	// A streamed disk (a part of its own in the repository) goes straight into the pool: nothing of it is kept here.
	const stagingDir = engine.deps.stagingDir;
	const total = manifest.disks.reduce((sum, d) => sum + d.bytes, 0);
	const copies = manifest.disks
		.filter((d) => d.snapshot === undefined)
		.map((d) => d.bytes);
	const staged = copies.reduce((sum, bytes) => sum + bytes, 0);
	const largest = Math.max(0, ...copies);
	// On another box the disks go into that box's pool straight from the staging folder here: no copy of the largest one in the pool.
	const needs = new Map<VmPoolName, number>();
	for (const disk of manifest.disks) {
		const pool = poolOf.get(disk.target) ?? "neo-vms";
		needs.set(pool, (needs.get(pool) ?? 0) + disk.bytes);
	}
	if (!stagingDir && box === "local")
		needs.set("neo-vms", (needs.get("neo-vms") ?? 0) + largest);
	const held: (() => void)[] = [];
	unspace = () => {
		for (const give of held.splice(0)) give();
	};
	try {
		try {
			for (const [pool, bytes] of needs)
				held.push(
					await machines.guard.check({
						bytes,
						purpose: "create",
						...boxNeed(box),
						...poolNeed(pool),
					}),
				);
			if (stagingDir) {
				const unpool = unspace;
				try {
					const unstage = await machines.guard.check({
						// a snapshot is restored into the staging folder first (all disks), then each disk is copied once more
						bytes: restic ? staged + largest : largest,
						purpose: "export",
						staging: stagingDir,
						output: stagingDir,
					});
					unspace = () => {
						unpool();
						unstage();
					};
				} catch (error) {
					unpool();
					throw error;
				}
			}
		} catch (error) {
			if (error instanceof NeoError && error.code === "CONFLICT")
				throw new NeoError(
					"CONFLICT",
					box === "local"
						? `Not enough local space to restore: ${((total + largest) / GB).toFixed(1)} GB needed. ${error.message}`
						: `Not enough room on ${where} to restore: ${(total / GB).toFixed(1)} GB needed there. ${error.message}`,
				);
			throw error;
		}
		// what the cloud-init of the machine calls itself, when neod knows (its CD in the backup says it too, but for a copy of a copy)
		const instance =
			input.mode === "new"
				? engine.deps.db
						.select({ instance: machineFirstStart.instance })
						.from(machineFirstStart)
						.where(eq(machineFirstStart.machineUuid, manifest.machine.uuid))
						.get()?.instance
				: undefined;
		const job = await jobs.start("vm.restore", {
			backupId: input.backupId,
			...(restic
				? { restic: restic.repo, snapshotId: restic.snapshotId }
				: { dir: (folder as NonNullable<typeof folder>).dir }),
			...(box === "local" ? {} : { box }),
			mode: input.mode,
			name,
			uuid,
			startAfter: input.mode === "new" ? input.startAfter : false,
			...(input.mode === "new" && input.ownIdentity
				? { ownIdentity: true }
				: {}),
			...(instance ? { seedInstance: instance } : {}),
			firmware: input.firmware,
			keepOldDisks,
			// said for each disk when one goes elsewhere than to the system disk: the server knows from it what is written to
			diskPool: [...poolOf.values()].some((pool) => pool !== "neo-vms")
				? Object.fromEntries(poolOf)
				: elsewhere,
			...(engine.deps.stagingDir ? { stagingDir: engine.deps.stagingDir } : {}),
		});
		// off after this because the restore leaves it so, whatever it was off for before
		if (input.mode === "overwrite" && box === "local")
			machines.places.leaveOff(uuid);
		if (restic) await engine.givePassword(job.id);
		if (wantsFirmware && manifest.firmwareEncrypted && dataKey)
			await writeFile(
				join(jobs.dirOf(job.id), FIRMWARE_KEY_FILE),
				backupFirmwareKey(dataKey, input.backupId).toString("base64"),
				{ mode: 0o600 },
			);
		// A disk the restore had to leave in the pool is remembered, shown and removable until it is gone (m-M).
		const unwatch = jobs.watch(job.id, (view) => {
			if (!isFinal(view.state)) return;
			queueMicrotask(() => unwatch());
			// once per job (the sweep asks the same question later and gets the same answer)
			void engine
				.recordLeftDisks(view)
				.catch((error) =>
					engine.deps.onError?.("old disks could not be remembered", error),
				);
		});
		holdUntilEnded(jobs, job.id, () => {
			// A restore that ended before it read the key (a damaged backup) must not leave it in the job's folder.
			void unlink(join(jobs.dirOf(job.id), FIRMWARE_KEY_FILE)).catch(() => {});
			unspace();
			release();
		});
		return {
			jobId: job.id,
			name,
			// a caller that named no box is told where the machine goes
			box,
			firmware: wantsFirmware ? "restore" : "fresh",
		};
	} catch (error) {
		unspace();
		release();
		throw error;
	}
}
