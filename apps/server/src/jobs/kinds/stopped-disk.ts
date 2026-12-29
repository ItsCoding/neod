import type { VmDriver } from "@neo/host";
import { NeoError, type VmPoolName } from "@neo/shared";
import { readImageHead } from "../../images/heads.js";
import {
	assertSelfContained,
	INFO_LIMITS,
	parseInfo,
	type RunTool,
} from "./machine-create.js";

// The front half of the jobs that turn a disk of a machine into a file of its own (an export, an image of the library): a copy of the disk
// in the job's staging folder that is consistent and is one file.

/** Refuses a machine that is not off; `when` says which sentence the owner reads. */
export async function assertStopped(
	vm: Pick<VmDriver, "get">,
	name: string,
	refusal: string,
): Promise<void> {
	const detail = await vm.get(name);
	if (!detail) throw new NeoError("NOT_FOUND", `${name} does not exist`);
	if (detail.state !== "stopped") throw new NeoError("CONFLICT", refusal);
}

/**
 * `qemu-img convert` follows the backing file an overlay names (an external snapshot) with neo's rights, and the pool files are not neo's to
 * read (L13): only a copy that is one file is converted. The format is the one the machine's definition says. A raw disk is never looked
 * at: a guest writes its first bytes. `refusal` makes the sentence out of the reason.
 */
export async function assertOneFile(
	runTool: RunTool,
	copy: string,
	format: "qcow2" | "raw",
	signal: AbortSignal,
	refusal: (why: string) => string,
): Promise<void> {
	try {
		if (format === "qcow2") await readImageHead(copy, "copy.qcow2");
		assertSelfContained(
			parseInfo(
				await runTool(
					"qemu-img",
					["info", "--output=json", "-f", format, "--", copy],
					{ signal, ...INFO_LIMITS },
				),
			),
			format,
			copy,
		);
	} catch (error) {
		if (error instanceof NeoError && error.code === "INVALID")
			throw new NeoError(
				"CONFLICT",
				refusal(error.message.replace(/^That image cannot be used: /, "")),
			);
		throw error;
	}
}

/** What the owner can do about a refusal of `assertOneFile`: only a disk that stands on another file has snapshots to delete. */
export const snapshotAdvice = (why: string, machine: string): string =>
	/backing file|other files/.test(why)
		? ` Delete the external snapshots of ${machine} first.`
		: "";

/** Copies a disk of a machine that is off to `copy`. A copy of a disk the guest was writing to is none: the machine is looked at again after. */
export async function copyStoppedDisk(
	vm: VmDriver,
	disk: { machine: string; pool: VmPoolName; volume: string },
	copy: string,
	refusal: { before: string; after: string },
): Promise<void> {
	await assertStopped(vm, disk.machine, refusal.before);
	await vm.downloadVolume(disk.pool, disk.volume, copy);
	await assertStopped(vm, disk.machine, refusal.after);
}
