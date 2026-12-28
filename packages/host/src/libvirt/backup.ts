import {
	DiskTarget,
	IsoName,
	NeoError,
	VM_DISK_POOLS,
	type VmPoolName,
	vmPoolDir,
} from "@neo/shared";
import type { VmDriver } from "../ports.js";
import { type Domains, domainRef } from "./domains.js";
import type { Virsh } from "./virsh.js";
import { escapeXml } from "./xml/escape.js";

type BackupMethods = Pick<VmDriver, "backupDisk">;

/** A backup of a big disk takes hours: its commands are not bounded by the default time limit. */
const LONG_MS = 6 * 3_600_000;
const POLL_MS = 1_000;

const JOB_ID = /^[a-z0-9]{12}$/;

/**
 * The scratch file of one backup: a pool volume whose name carries only the job id and the disk name, both checked
 * before they get here, so nothing a person typed ends up in a path (and it is a valid image name for `vol-download`).
 */
export function backupVolumeName(id: string, target: string): string {
	return `neo-backup-${id}-${target}.qcow2`;
}

/**
 * Whether a volume name is the scratch copy of a backup (`backupVolumeName`: the job id of 12 characters and the guest device). Only a
 * name of exactly this form counts; nothing a machine's guest or a person typed into a name is taken for one by a looser match.
 */
export function isScratchVolume(name: string): boolean {
	return /^neo-backup-[a-z0-9]{12}-(?:vd|sd|nvme)[a-z0-9]{1,4}\.qcow2$/.test(
		name,
	);
}

/**
 * The `backup-begin` XML (push mode): this disk goes to the scratch file as qcow2, every other disk and CD drive of
 * the machine is left out. `others` are guest device names (checked by the caller).
 */
export function backupXml(
	target: string,
	file: string,
	others: string[],
): string {
	return `<domainbackup mode='push'>
  <disks>
    <disk name='${escapeXml(target)}' backup='yes' type='file'>
      <target file='${escapeXml(file)}'/>
      <driver type='qcow2'/>
    </disk>
${others.map((name) => `    <disk name='${escapeXml(name)}' backup='no'/>`).join("\n")}
  </disks>
</domainbackup>
`;
}

const UNIT: Record<string, number> = {
	B: 1,
	KiB: 1024,
	MiB: 1024 ** 2,
	GiB: 1024 ** 3,
	TiB: 1024 ** 4,
};

const bytesOf = (text: string | undefined): number | null => {
	const m = /^([\d.]+)\s*(B|KiB|MiB|GiB|TiB)$/.exec((text ?? "").trim());
	if (!m?.[1] || !m[2]) return null;
	const value = Number(m[1]) * (UNIT[m[2]] ?? 1);
	return Number.isFinite(value) ? value : null;
};

export interface JobInfo {
	/** `Job type:` as libvirt prints it (`None`, `Unbounded`, `Bounded`, `Completed`, `Failed`, `Cancelled`). */
	type: string;
	processed: number | null;
	total: number | null;
}

/** `virsh domjobinfo`: the job type and how much of the data is done. */
export function parseJobInfo(output: string): JobInfo {
	const field = (name: string): string | undefined =>
		new RegExp(`^${name}:\\s*(.+)$`, "m").exec(output)?.[1]?.trim();
	return {
		type: field("Job type") ?? "None",
		processed: bytesOf(field("Data processed")),
		total: bytesOf(field("Data total")),
	};
}

export interface BackupDeps {
	virsh: Virsh;
	domains: Domains;
	storage: Pick<VmDriver, "convertVolume" | "deleteVolume" | "volumes">;
	/** Wait between two looks at the job; tests make it instant. */
	sleep?: (ms: number) => Promise<void>;
	pollMs?: number;
}

const defaultSleep = (ms: number) =>
	new Promise<void>((done) => setTimeout(done, ms));

function invalid(message: string): never {
	throw new NeoError("INVALID", message);
}

/**
 * The point-in-time copy of one disk of a machine (2c.6; 4.3a reuses it). A running machine is copied with libvirt's
 * backup API (`backup-begin`, push mode): QEMU writes a standalone qcow2 into a scratch file in the pool directory
 * while the guest keeps running, the copy is the state at the begin (crash-consistent: the guest sees it like pulling
 * the plug, unsaved data in memory is missing and the filesystem may need a check on boot; the guest is not frozen), and the machine's disk chain is not touched
 * (whatever its snapshot strategy). neo never reads or writes the file itself: the caller moves it with
 * `downloadVolume` and removes it with `deleteVolume` (L13). A stopped machine's disk is converted by libvirt
 * (`vol-create-from`). Whatever fails, the scratch file is gone before the error leaves.
 */
export function createBackup(deps: BackupDeps): BackupMethods {
	const { virsh, domains, storage } = deps;
	const sleep = deps.sleep ?? defaultSleep;
	const pollMs = deps.pollMs ?? POLL_MS;

	/** The scratch volume, whether or not libvirt has noticed it yet. Never throws. */
	async function discard(pool: VmPoolName, name: string): Promise<void> {
		try {
			await virsh.raw(["pool-refresh", "--pool", pool]);
			if ((await storage.volumes(pool)).some((v) => v.name === name))
				await storage.deleteVolume(pool, name);
		} catch {
			// What cannot be removed here is reported by the caller's own cleanup; the original error matters more.
		}
	}

	async function sizeOf(pool: VmPoolName, name: string): Promise<number> {
		const found = (await storage.volumes(pool)).find((v) => v.name === name);
		if (!found)
			throw new NeoError(
				"INTERNAL",
				"The copy of the disk was not found after it finished",
			);
		return found.allocationBytes;
	}

	return {
		async backupDisk(name, target, opts) {
			if (!DiskTarget.safeParse(target).success) invalid("Invalid disk name");
			if (!JOB_ID.test(opts.id)) invalid("Invalid backup id");
			// The scratch directory is a pool directory of neo's: QEMU may write there and libvirt sees the file.
			const scratch = VM_DISK_POOLS.find(
				(pool) => vmPoolDir(pool) === opts.scratchDir,
			);
			if (!scratch) invalid("The copy goes into the machine pool directory");
			const ref = await domainRef(virsh, name);
			const data = await domains.getDomain(name);
			if (!data)
				throw new NeoError("NOT_FOUND", `The machine ${name} does not exist`);
			const disk = data.parsed.disks.find((d) => d.target === target);
			if (!disk)
				throw new NeoError("NOT_FOUND", `${name} has no disk ${target}`);
			if (disk.readonly) invalid("A read-only disk has no state to copy");
			const volumeName = backupVolumeName(opts.id, target);
			if (!IsoName.safeParse(volumeName).success)
				invalid("Invalid backup name");
			const file = `${vmPoolDir(scratch)}/${volumeName}`;
			opts.signal?.throwIfAborted();
			// the copy goes into a file libvirt makes now, never into one that is there already (whoever wrote it); nobody else
			// writes it until the copy is done
			await opts.claim?.([volumeName]);
			if ((await storage.volumes(scratch)).some((v) => v.name === volumeName))
				throw new NeoError(
					"CONFLICT",
					"The copy of this disk is already there; remove it before a new one is made",
				);

			if (data.state === "stopped") {
				if (!disk.pool || !disk.volume)
					throw new NeoError(
						"CONFLICT",
						"Only disks in the neod storage can be copied",
					);
				// the format the definition says, never what the file looks like (a guest writes the content of a raw disk)
				const format = disk.format;
				if (format !== "qcow2" && format !== "raw")
					throw new NeoError(
						"CONFLICT",
						"Only raw and qcow2 disks can be copied",
					);
				try {
					await storage.convertVolume(
						{ pool: disk.pool, volume: disk.volume, format },
						{ pool: scratch, volume: volumeName, format: "qcow2" },
					);
					opts.onProgress?.(100);
					return {
						file,
						format: "qcow2" as const,
						bytes: await sizeOf(scratch, volumeName),
						quiesced: false,
					};
				} catch (error) {
					await discard(scratch, volumeName);
					throw error;
				}
			}

			const others = [
				...data.parsed.disks.map((d) => d.target),
				...data.parsed.cdroms.map((c) => c.target),
			].filter((t) => t !== target);
			// `opts.quiesce` is deliberately not used here: libvirt 11.3's `backup-begin` has no `--quiesce` option (the
			// command fails with "doesn't support option --quiesce"), and freezing the guest ourselves with `domfsfreeze`
			// can hang inside libvirtd (180 s and more, keeping the domain's agent job, so every later agent call fails).
			// A running machine is copied crash-consistent, like a power cut, whether its agent answers or not.
			// Copies with frozen file systems come back with the snapshot route (`snapshot-create-as --quiesce`; applications
			// are consistent only with VSS writers or fsfreeze hooks in the guest).
			let begun = false;
			try {
				await virsh.run(
					["backup-begin", "--domain", ref, "--backupxml", "/dev/stdin"],
					{ input: backupXml(target, file, others), timeoutMs: LONG_MS },
				);
				begun = true;
				await opts.onBegun?.();
				await waitForJob(ref, opts);
				await virsh.run(["pool-refresh", "--pool", scratch]);
				opts.onProgress?.(100);
				return {
					file,
					format: "qcow2" as const,
					bytes: await sizeOf(scratch, volumeName),
					quiesced: false,
				};
			} catch (error) {
				if (begun) await abort(ref);
				await discard(scratch, volumeName);
				throw error;
			}
		},
	};

	/** Ends a backup job that is still running (a cancelled export, a failed wait). Never throws. */
	async function abort(ref: string): Promise<void> {
		try {
			await virsh.raw(["domjobabort", "--domain", ref]);
		} catch {
			// no job any more
		}
	}

	/** Follows the push job until libvirt reports no job; a job that did not complete is an error. */
	async function waitForJob(
		ref: string,
		opts: { signal?: AbortSignal; onProgress?: (percent: number) => void },
	): Promise<void> {
		for (;;) {
			opts.signal?.throwIfAborted();
			const info = parseJobInfo(
				await virsh.run(["domjobinfo", "--domain", ref]),
			);
			if (info.type === "None") break;
			if (info.processed !== null && info.total) {
				// the last percent belongs to the finished job
				opts.onProgress?.(
					Math.min(99, Math.floor((info.processed / info.total) * 100)),
				);
			}
			await sleep(pollMs);
		}
		const done = parseJobInfo(
			(await virsh.raw(["domjobinfo", "--domain", ref, "--completed"])).stdout,
		);
		if (done.type !== "Completed")
			throw new NeoError(
				"INTERNAL",
				`The copy of the disk did not finish (${done.type})`,
			);
	}
}
