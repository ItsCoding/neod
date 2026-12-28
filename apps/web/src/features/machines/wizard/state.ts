import {
	type BoxId,
	type CreateMachineInput,
	type DiskBus,
	type ImageRef,
	type IsoImage,
	isNasPool,
	type Machine,
	MachineName,
	type MachinePlace,
	type Preset,
} from "@neo/shared";
import { boxOfImage, isWhole } from "@/features/machines/library/image-boxes";
import type { Step } from "@/features/machines/wizard/validate";

export type Source = "iso" | "blank" | "import" | "clone";

export type WizardState = {
	source: Source;
	/** Library image name (ISO for `iso`, disk image for `import`). */
	image: string | null;
	cloneOf: string | null;
	os: Preset;
	name: string;
	vcpus: number;
	memoryMiB: number;
	diskGiB: number;
	diskBus: DiskBus;
	/** Where the disk lies on this server; a machine of another box has one place only. */
	place: MachinePlace;
	network: "bridge" | "nat";
	mac: string;
	startAfter: boolean;
	/** The box the machine is made on: `local` is this one. The Where step sets it (only with a second box). */
	box: BoxId;
};

/** Smart defaults per guest OS, from the click dummy's OS table. */
export const OS_DEFAULTS: Record<
	Preset,
	{
		label: string;
		desc: string;
		vcpus: number;
		memoryMiB: number;
		diskGiB: number;
		prefix: string;
		uefi: boolean;
		tpm: boolean;
		virtio: boolean;
	}
> = {
	linux: {
		label: "Linux",
		desc: "Debian, Ubuntu, Fedora, Arch and friends",
		vcpus: 2,
		memoryMiB: 4096,
		diskGiB: 40,
		prefix: "debian",
		uefi: true,
		tpm: false,
		virtio: false,
	},
	windows11: {
		label: "Windows 11",
		desc: "Needs UEFI, TPM 2.0 and virtio drivers",
		vcpus: 4,
		memoryMiB: 8192,
		diskGiB: 80,
		prefix: "win11",
		uefi: true,
		tpm: true,
		virtio: true,
	},
	other: {
		label: "Other",
		desc: "BSD, appliances, anything else",
		vcpus: 2,
		memoryMiB: 2048,
		diskGiB: 20,
		prefix: "vm",
		uefi: false,
		tpm: false,
		virtio: false,
	},
};

/** The first free `<prefix>-NN` name for the OS (the dummy's `suggest`). */
export function suggestName(os: Preset, taken: readonly string[]): string {
	const prefix = OS_DEFAULTS[os].prefix;
	for (let i = 1; i < 100; i += 1) {
		const name = `${prefix}-${String(i).padStart(2, "0")}`;
		if (!taken.includes(name)) return name;
	}
	return prefix;
}

/** An image a machine can be made from: a whole file that can be read now. */
export const isUsable = (image: IsoImage): boolean =>
	isWhole(image) && !image.unavailable;

/**
 * Where the image of that name is taken from for a machine on `box`: the library of that box; for this server then its NAS,
 * so that nothing is copied that is here already; else another box that has it (the create job copies it over, or reads it
 * for an import); else a folder of the NAS, which is this server's.
 */
export function imageFor(
	isos: readonly IsoImage[],
	name: string,
	box: BoxId,
): { image: ImageRef; from?: BoxId } {
	const named = isos.filter((i) => i.name === name && isUsable(i));
	const library = named.filter((i) => i.pool === "neo-iso");
	const found =
		library.find((i) => boxOfImage(i) === box) ??
		(box === "local" ? named.find((i) => isNasPool(i.pool)) : undefined) ??
		library.find((i) => boxOfImage(i) === "local") ??
		library[0];
	if (found) {
		const from = boxOfImage(found);
		return {
			image: { pool: found.pool, volume: name },
			...(from === box ? {} : { from }),
		};
	}
	// an image nobody has goes as it was named: the server says that it is not there
	const pool = named[0]?.pool ?? "neo-iso";
	return {
		image: { pool, volume: name },
		...(isNasPool(pool) && box !== "local" ? { from: "local" as BoxId } : {}),
	};
}

/** Installer image of an OS: a Windows image for Windows 11, else the first Linux or other installer. */
export function defaultImage(
	os: Preset,
	isos: readonly IsoImage[],
): string | null {
	// those of this server first: they need no copy when the machine is made here
	const installers = isos
		.filter((i) => i.kind === "installer" && isUsable(i))
		.sort(
			(a, b) =>
				Number(boxOfImage(a) !== "local") - Number(boxOfImage(b) !== "local"),
		);
	const match =
		os === "windows11"
			? installers.find((i) => /win/i.test(i.name))
			: installers.find((i) => !/win/i.test(i.name));
	return (match ?? installers[0])?.name ?? null;
}

/** The initial wizard state: defaults for the OS, with the `?source=`, `?image=` and `?clone=` link parameters applied. */
export function initialState(input: {
	source?: string;
	image?: string;
	clone?: string;
	taken: readonly string[];
	isos: readonly IsoImage[];
	machines: readonly Machine[];
	/** The host has the bridge `br0` (LAN). */
	bridged: boolean;
	natAvailable: boolean;
}): WizardState {
	const source: Source =
		input.source === "import" ||
		input.source === "blank" ||
		input.source === "clone"
			? input.source
			: "iso";
	const cloneOf =
		input.clone ??
		(source === "clone" ? (input.machines[0]?.name ?? null) : null);
	const from = cloneOf
		? input.machines.find((m) => m.name === cloneOf)
		: undefined;
	const os: Preset =
		from?.preset ??
		(input.image && /win/i.test(input.image) ? "windows11" : "linux");
	const defaults = OS_DEFAULTS[os];
	return {
		source,
		image:
			input.image ?? (source === "iso" ? defaultImage(os, input.isos) : null),
		cloneOf,
		os,
		name:
			from &&
			!input.taken.includes(`${from.name}-clone`) &&
			MachineName.safeParse(`${from.name}-clone`).success
				? `${from.name}-clone`
				: suggestName(os, input.taken),
		vcpus: from?.vcpus ?? defaults.vcpus,
		memoryMiB: from?.memoryMiB ?? defaults.memoryMiB,
		diskGiB: defaults.diskGiB,
		diskBus: "virtio",
		place: "system",
		// Bridged LAN is the default when the host has it; NAT otherwise.
		network: input.bridged || !input.natAvailable ? "bridge" : "nat",
		mac: "",
		startAfter: true,
		// a clone is made on the box of its source (the server refuses any other)
		box: from?.box ?? "local",
	};
}

/**
 * Steps shown for a source: a clone keeps the guest OS of its machine, so that step is left out. With a second box the Where step
 * comes after Disk; a clone has none, because the copy never leaves the box of its source.
 */
export function stepsFor(source: Source, twoBoxes = false): Step[] {
	if (source === "clone")
		return ["source", "hardware", "disk", "network", "review"];
	return twoBoxes
		? ["source", "os", "hardware", "disk", "where", "network", "review"]
		: ["source", "os", "hardware", "disk", "network", "review"];
}

/** The `machines.create` input of the wizard state. `opId` is fixed per Create click (see the wizard). */
export function toCreateInput(
	state: WizardState,
	opId: string,
	/** The images of every box, to say where the chosen one lies. */
	isos: readonly IsoImage[] = [],
): CreateMachineInput {
	const base = {
		opId,
		name: state.name,
		preset: state.os,
		vcpus: state.vcpus,
		memoryMiB: state.memoryMiB,
		diskGiB: state.diskGiB,
		diskBus: state.diskBus,
		network:
			state.network === "bridge"
				? ({ kind: "bridge", bridge: "br0" } as const)
				: ({ kind: "nat" } as const),
		startAfter: state.startAfter,
		...(state.mac ? { mac: state.mac.toLowerCase() } : {}),
		// only a machine for another box names it: this box is what the server takes when none is said
		...(state.box !== "local" ? { box: state.box } : {}),
		...(state.box === "local" && state.place !== "system"
			? { place: state.place }
			: {}),
	};
	if (state.source === "clone") {
		return { ...base, source: { kind: "clone", from: state.cloneOf ?? "" } };
	}
	if (state.source === "blank") return { ...base, source: { kind: "blank" } };
	return {
		...base,
		source: {
			kind: state.source === "import" ? "import" : "iso",
			...imageFor(isos, state.image ?? "", state.box),
		},
	};
}
