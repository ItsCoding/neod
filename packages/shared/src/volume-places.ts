import { z } from "zod";

/**
 * Docker volumes as Files lists them ("Volumes, read only"): this server's volumes, each in exactly one group (a stack or
 * compose project, a single container, or "Not used"). Built by the server (`docker/volume-places.ts`); none of a volume's
 * driver options is in it, as those of a CIFS volume can hold a password.
 */

export const VolumeUser = z.object({
	container: z.string(),
	/** Where the container has the volume. */
	target: z.string(),
	running: z.boolean(),
	/** A running database that may write here. */
	database: z.boolean(),
});
export type VolumeUser = z.infer<typeof VolumeUser>;

export const VolumeOwner = z.object({
	kind: z.enum(["stack", "project", "container"]),
	name: z.string(),
});
export type VolumeOwner = z.infer<typeof VolumeOwner>;

export const VolumePlace = z.object({
	/** Docker's name. For an unnamed volume it is random: it is shown nowhere (`label` is). */
	name: z.string(),
	/** What is shown. */
	label: z.string(),
	unnamed: z.boolean(),
	/** null: "Not used". */
	owner: VolumeOwner.nullable(),
	usedBy: z.array(VolumeUser),
	/** The owner is a stack or project none of whose containers runs. */
	idle: z.boolean(),
	database: z.boolean(),
	/** Files opens this folder in place of the volume. */
	folder: z.string().nullable(),
	folderKind: z.enum(["nas", "host"]).nullable(),
	/** Why it cannot be opened from Files. */
	closed: z.string().nullable(),
	createdAt: z.number().nullable(),
});
export type VolumePlace = z.infer<typeof VolumePlace>;

/**
 * `stack:x`, `project:x`, `container:x` or `unused`: what a group is in an address. The name is any text, as a compose
 * project label written by hand is: it is only ever compared with the groups there are, and never sent to the server.
 */
export const VolumeGroupId = z
	.string()
	.regex(/^(unused|(stack|project|container):[\s\S]+)$/);

export interface VolumeGroup {
	id: string;
	kind: VolumeOwner["kind"] | "unused";
	name: string;
	volumes: VolumePlace[];
}

/**
 * What a volume Docker named itself is called, in Files and in a stack's backup: who has it (the service, or the container where
 * two of one service would read the same) and the path inside it.
 */
export const unnamedVolumeLabel = (user: string, path: string): string =>
	`${user} · ${path}`;

export const volumeGroupId = (place: Pick<VolumePlace, "owner">): string =>
	place.owner ? `${place.owner.kind}:${place.owner.name}` : "unused";

// stacks and projects together, then single containers, then what nothing uses
const RANK = { stack: 0, project: 0, container: 1, unused: 2 } as const;
const byText = new Intl.Collator("en", { numeric: true }).compare;

export function groupVolumePlaces(
	places: readonly VolumePlace[],
): VolumeGroup[] {
	const groups = new Map<string, VolumeGroup>();
	for (const place of places) {
		const id = volumeGroupId(place);
		let group = groups.get(id);
		if (!group) {
			group = {
				id,
				kind: place.owner?.kind ?? "unused",
				name: place.owner?.name ?? "Not used",
				volumes: [],
			};
			groups.set(id, group);
		}
		group.volumes.push(place);
	}
	for (const group of groups.values())
		group.volumes.sort(
			(a, b) => byText(a.label, b.label) || byText(a.name, b.name),
		);
	return [...groups.values()].sort(
		(a, b) => RANK[a.kind] - RANK[b.kind] || byText(a.name, b.name),
	);
}
