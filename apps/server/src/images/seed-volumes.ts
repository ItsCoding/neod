import { Readable } from "node:stream";
import type { VmDriver } from "@neo/host";
import {
	type ImageRef,
	isSeedName,
	MachineUuid,
	NeoError,
	SEED_PREFIX,
} from "@neo/shared";

// The CDs of `seed.ts` as files of a box's library, next to the ISO files. A machine has one or two: the first one, which holds the hash
// of a password until the machine has read it, and the quiet one that takes its place and stays.

const NAME = new RegExp(`^${SEED_PREFIX}([0-9a-f-]{36})(-first)?\\.iso$`);

export const seedName = (uuid: string, first = false): string =>
	`${SEED_PREFIX}${uuid}${first ? "-first" : ""}.iso`;
export const seedImage = (uuid: string, first = false): ImageRef => ({
	pool: "neo-iso",
	volume: seedName(uuid, first),
});

/** Whose CD a file of the library is, or null when it is none of these. */
export function seedOf(name: string): { uuid: string; first: boolean } | null {
	const match = NAME.exec(name);
	return match && MachineUuid.safeParse(match[1]).success
		? { uuid: match[1] as string, first: match[2] !== undefined }
		: null;
}

/** Nobody else works with these files: not an upload or a download of such a name, not a drive, not a delete. */
export function assertNoSeed(name: string): void {
	if (isSeedName(name))
		throw new NeoError(
			"INVALID",
			`Names that begin with ${SEED_PREFIX} are neod's own`,
		);
}

/**
 * Writes a CD into the library of a box, straight from memory: it lies in no other file on the way. One that is there is replaced (the
 * same machine's, maybe cut off half way), and one that could not be written whole does not stay: it would pass for a good one.
 */
export async function putSeed(
	vm: Pick<VmDriver, "createVolume" | "writeVolume" | "deleteVolume">,
	name: string,
	content: Buffer,
): Promise<void> {
	const create = () => vm.createVolume("neo-iso", name, content.length, "raw");
	await create().catch(async (error: unknown) => {
		if (!(error instanceof NeoError && error.code === "CONFLICT")) throw error;
		const gone = await dropSeed(vm, name).then(
			() => true,
			() => false,
		);
		// one that cannot be deleted now is written over
		if (gone) await create();
	});
	try {
		await vm.writeVolume(
			"neo-iso",
			name,
			content.length,
			Readable.from([content]),
		);
	} catch (error) {
		await dropSeed(vm, name).catch(() => {});
		throw error;
	}
}

/** Deletes a CD; one that is not there is done. */
export async function dropSeed(
	vm: Pick<VmDriver, "deleteVolume">,
	name: string,
): Promise<void> {
	await vm.deleteVolume("neo-iso", name).catch((error: unknown) => {
		if (!(error instanceof NeoError && error.code === "NOT_FOUND")) throw error;
	});
}
