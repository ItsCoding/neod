import {
	type HelperClient,
	type HostDrivers,
	helperOn,
	type VmDriver,
	vmOn,
} from "@neo/host";
import { BoxId } from "@neo/shared";

// The box a job works on. Every job that follows the disks of a machine, or a pool, carries `box` in its parameters (absent means this
// server) and takes its VM driver and its helper from that box: `vmOn(host.vm, box)` says which box a pool or volume call is about.

export const JobBox = BoxId.optional();

/** The boxes (other than this server) a job with this `box` parameter works on: what `JobImpl.boxes` answers. */
export const boxesOf = (p: { box?: BoxId | undefined }): BoxId[] =>
	p.box && p.box !== "local" ? [p.box] : [];

/** The VM driver of the box the job works on. */
export const vmOfJob = (host: HostDrivers, box: BoxId | undefined): VmDriver =>
	vmOn(host.vm, box ?? "local");

/** The neo-helper of the box the job works on (UEFI variables, TPM state, the QEMU log). */
export const helperOfJob = (
	host: HostDrivers,
	box: BoxId | undefined,
): HelperClient => helperOn(host.vm, host.helper, box ?? "local");
