import { type VolumeInfo, vmOn } from "@neo/host";
import {
	type BoxId,
	type CreateMachineInput,
	isSeedName,
	type Machine,
	NeoError,
} from "@neo/shared";
import type { Db } from "../db/open.js";
import { WINDOWS_REASON } from "../images/identity.js";
import { hashPassword } from "../images/password-hash.js";
import { imageRecord } from "../images/records.js";
import type { MachineCreateParams } from "../jobs/kinds/machine-create.js";
import type { FirstStartRow, FirstStarts } from "./first-start.js";

// What a create request means for the machine's first start: which CD the job makes, what is written down about it, and what the job is
// handed. A password ends here: only its hash goes on.

export interface FirstStartPlan {
	params: Pick<MachineCreateParams, "seed" | "seedInstance">;
	/** What `FirstStarts.expect` is told, without the machine and its box. */
	row: Pick<FirstStartRow, "kind" | "way"> &
		Partial<
			Pick<FirstStartRow, "source" | "user" | "instance" | "state" | "reason">
		>;
	/** The content of `FIRST_USER_FILE`. It holds the hash. */
	handOver?: string;
}

const invalid = (message: string): never => {
	throw new NeoError("INVALID", message);
};

export async function planFirstStart(
	d: {
		db: Db;
		starts: FirstStarts;
		machines: readonly Machine[];
	},
	input: CreateMachineInput,
	box: BoxId,
	/** The image an import takes, as its box lists it. */
	image: VolumeInfo | undefined,
): Promise<FirstStartPlan | null> {
	const { source, firstStart, ownIdentity } = input;
	const madeFrom =
		source.kind === "import" && source.image.pool === "neo-iso" && image
			? imageRecord(d.db, source.from ?? box, image)
			: null;
	const machineImage = madeFrom?.origin === "machine";

	if (firstStart) {
		if (source.kind !== "import")
			return invalid(
				"Only a machine made from a disk image can be given a user: an installer asks for it itself",
			);
		if (input.preset !== "linux")
			return invalid("Only a Linux system can be given a user this way");
		const { user, sshKey, password, guestAgent } = firstStart;
		return {
			params: { seed: "first" },
			row: { kind: "first", way: "cloud-init", user },
			handOver: JSON.stringify({
				user,
				...(sshKey ? { sshKey } : {}),
				...(password ? { passwordHash: await hashPassword(password) } : {}),
				guestAgent,
				...((ownIdentity ?? machineImage) ? { copy: true } : {}),
			}),
		};
	}

	if (source.kind !== "clone" && source.kind !== "import")
		return ownIdentity
			? invalid("Only a copy of a machine can be given an identity of its own")
			: null;

	const from =
		source.kind === "clone"
			? d.machines.find((m) => m.name === source.from)
			: undefined;
	const windows = input.preset === "windows11" || from?.os.family === "windows";
	const wanted =
		ownIdentity ??
		(!windows &&
			(source.kind === "clone" ? from?.os.family === "linux" : machineImage));
	const before = from
		? d.starts.row(from.id)
		: machineImage && madeFrom?.originRef
			? rowOfName(d, madeFrom.originRef)
			: undefined;
	if (!wanted)
		// it stays who it is, also for its cloud-init: with no CD some systems take themselves for new ones
		return source.kind === "clone" && before && !windows
			? {
					params: { seed: "quiet", seedInstance: before.instance },
					row: {
						kind: before.kind,
						way: before.way,
						source: before.source,
						instance: before.instance,
						state: "confirmed",
					},
				}
			: null;
	const name =
		from?.name ??
		madeFrom?.originRef ??
		(source.kind === "import" ? source.image.volume : null);
	if (windows)
		return {
			params: {},
			row: {
				kind: "identity",
				way: "by-hand",
				source: name,
				state: "by-hand",
				reason: WINDOWS_REASON,
			},
		};
	return {
		params: { seed: "identity" },
		row: {
			kind: "identity",
			// only what is known: a machine neod set up through cloud-init has it, any other may not
			way:
				before && before.way === "cloud-init" && before.state !== "failed"
					? "cloud-init"
					: "agent",
			source: name,
		},
	};
}

function rowOfName(
	d: { starts: FirstStarts; machines: readonly Machine[] },
	name: string,
): FirstStartRow | undefined {
	const machine = d.machines.find((m) => m.name === name);
	return machine && d.starts.row(machine.id);
}

/** Refuses to change a drive that holds the CD of a first start: the machine may still have to read it. */
export async function assertDriveFree(
	machines: { list(): Machine[]; driver: Parameters<typeof vmOn>[0] },
	starts: FirstStarts,
	name: string,
	target: string | null,
): Promise<void> {
	const machine = machines.list().find((m) => m.name === name);
	const row = machine && starts.row(machine.id);
	if (!machine || row?.kind !== "first" || row.state !== "waiting") return;
	const detail = await vmOn(machines.driver, machine.box).get(name);
	const drive = target
		? detail?.cdroms.find((cd) => cd.target === target)
		: detail?.cdroms[0];
	if (drive?.image && isSeedName(drive.image.volume))
		throw new NeoError(
			"CONFLICT",
			`${name} reads its first set-up from this drive; neod takes the CD out when the machine is done. Use the other drive`,
		);
}
