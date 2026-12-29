import type { HostCapacity } from "@neo/shared";
import { MacAddress, MachineName } from "@neo/shared";
import { formatMemorySlider } from "@/features/machines/format";
import type { WizardState } from "@/features/machines/wizard/state";

const GIB = 1024 ** 3;
/** Free RAM left after a machine is placed, below which the fit is "tight" (the host and Docker need room too). */
export const HEADROOM_MIB = 2048;

export type Step =
	| "source"
	| "os"
	| "hardware"
	| "start"
	| "disk"
	| "where"
	| "network"
	| "review";

/** The name rules are `MachineName` (what neo creates), plus "not taken yet". */
export function nameError(
	name: string,
	taken: readonly string[],
): string | null {
	if (!MachineName.safeParse(name).success) {
		return "Use 2 to 40 lowercase letters, digits and dashes. It must start with a letter or a digit.";
	}
	if (taken.includes(name)) return `A machine called ${name} already exists.`;
	return null;
}

/** An empty MAC means a generated address; otherwise the `MacAddress` rule (unicast). */
export function macError(mac: string): string | null {
	if (mac === "") return null;
	return MacAddress.safeParse(mac).success
		? null
		: "MAC address looks wrong. Use the form 52:54:00:12:34:56, with an even first octet.";
}

export type RamFit = {
	state: "fits" | "tight" | "no";
	freeMiB: number;
	leftMiB: number;
};

/** Memory left on the host for this machine: `fits`, `tight` (under the headroom) or `no`. */
export function ramFit(memoryMiB: number, capacity: HostCapacity): RamFit {
	const freeMiB = capacity.memoryMiB - capacity.assignedMemoryMiB;
	const leftMiB = freeMiB - memoryMiB;
	const state =
		memoryMiB > freeMiB ? "no" : leftMiB < HEADROOM_MIB ? "tight" : "fits";
	return { state, freeMiB, leftMiB };
}

/** The disk must fit the free space on the pool (98 % of it, as the dummy did). */
export const diskFits = (diskGiB: number, capacity: HostCapacity) =>
	diskGiB * GIB <= capacity.pool.availableBytes * 0.98;

/** Error of one step, or null when it may be left. */
export function stepError(
	step: Step,
	state: WizardState,
	ctx: {
		capacity: HostCapacity;
		taken: readonly string[];
		/**
		 * Whether Hardware and Disk are held to the room of the box. With a second box they are not: the box is chosen after them,
		 * and the Where step decides whether the machine fits the box that was chosen.
		 */
		checkFit?: boolean;
		/** What is wrong with the user of the first start; the wizard knows the password, this state does not. */
		firstStart?: string | null;
	},
): string | null {
	const checkFit = ctx.checkFit ?? true;
	switch (step) {
		case "source":
			if (state.source === "iso" && !state.image) {
				return "Choose an installation image, or pick Blank disk to attach one later.";
			}
			if (state.source === "import" && !state.image) {
				return "Choose a disk image from the library.";
			}
			if (state.source === "ready" && !state.image) {
				return "Download the ready system first. It is used as soon as it is in the library.";
			}
			if (state.source === "clone" && !state.cloneOf) {
				return "Choose a machine to clone.";
			}
			return null;
		case "os":
			return null;
		case "hardware": {
			const name = nameError(state.name, ctx.taken);
			if (name) return name;
			const fit = ramFit(state.memoryMiB, ctx.capacity);
			if (checkFit && fit.state === "no") {
				return `Not enough unassigned memory for ${formatMemorySlider(state.memoryMiB / 1024)}. Lower the memory or free some from another machine.`;
			}
			return null;
		}
		case "start":
			return ctx.firstStart ?? null;
		case "disk":
			return !checkFit || diskFits(state.diskGiB, ctx.capacity)
				? null
				: "The disk is larger than the free space on the pool.";
		case "where":
			// the verdict of the chosen box is the Where step's own (`whereVerdict`); the wizard holds Next back with its reason
			return null;
		case "network":
			return macError(state.mac);
		case "review":
			return null;
	}
}
