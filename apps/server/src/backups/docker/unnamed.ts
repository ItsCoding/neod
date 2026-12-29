import { createHash } from "node:crypto";
import type { ContainerRecord } from "@neo/host";
import {
	ANONYMOUS_VOLUME,
	NeoError,
	type StackBackupVolume,
	type StackVolumePlace,
	unnamedVolumeLabel,
	VolumeName,
} from "@neo/shared";
import { z } from "zod";
import type { LiveStackVolume } from "./eligibility.js";

// The volumes of a stack that have no name of their own (64 hex: a `VOLUME` of an image, `- /data` in a compose file). Docker
// puts no compose project on them and makes a new one, with a new name, whenever the container is made anew. So they are found
// through the containers of the stack and told by the service and the path that has them; the random name is only what Docker is
// asked for, never what the owner reads. A volume no container has now belongs to no place: it is left alone.

/**
 * A refusal of the plan of a restore for the volume itself: it has nowhere it can safely go. Nothing has been touched. Apart from
 * the other refusals of a restore (busy, the repository), so that a caller can tell them apart.
 */
export class VolumePlaceError extends NeoError {}

/** A volume as a container of a stack has it: where, and by which of the service's containers. */
export interface VolumeUse extends StackVolumePlace {
	/** Compose's container number: it tells two containers of one service apart, also after they are made anew. */
	number: number;
	container: string;
	running: boolean;
}

/** Every volume of the stack's containers, by name; in each list the running container first. */
export type StackUses = Map<string, VolumeUse[]>;

/**
 * The containers of the stack's services. A one-off `compose run` is not the app, nor is a container that names the project but no
 * service.
 */
export function stackUses(
	stack: string,
	containers: readonly ContainerRecord[],
): StackUses {
	const uses: StackUses = new Map();
	for (const c of containers) {
		if (c.project !== stack || !c.service) continue;
		if (c.labels["com.docker.compose.oneoff"] === "True") continue;
		for (const m of c.mounts ?? []) {
			if (m.type !== "volume" || !m.volume) continue;
			const list = uses.get(m.volume) ?? [];
			list.push({
				service: c.service,
				path: m.target,
				number: Number(c.labels["com.docker.compose.container-number"]) || 1,
				container: c.name,
				running: c.state === "running",
			});
			uses.set(m.volume, list);
		}
	}
	for (const list of uses.values())
		list.sort(
			(a, b) =>
				Number(b.running) - Number(a.running) ||
				a.number - b.number ||
				a.container.localeCompare(b.container),
		);
	return uses;
}

export const placeKey = (p: StackVolumePlace): string =>
	`${p.service}\0${p.path}`;

const samePlace = (a: StackVolumePlace, b: StackVolumePlace): boolean =>
	a.service === b.service && a.path === b.path;

export const placeWords = (p: StackVolumePlace): string =>
	unnamedVolumeLabel(p.service, p.path);

export const goneSentence = (place: StackVolumePlace): string =>
	`Unnamed volume ${placeWords(place)}: ${place.service} has no volume at ${place.path} now, so it was not backed up`;

/** The id of a place among the mounts of an auto-update's safety copy: it stays when the volume there gets a new name. */
export const placeId = (p: StackVolumePlace): string =>
	`unnamed-${createHash("sha256").update(placeKey(p)).digest("hex").slice(0, 16)}`;

/**
 * The volumes of a stack as the backup rule takes them: the named ones by their compose project, the unnamed ones by the
 * containers that have them now (with their places).
 */
export function stackLiveVolumes(
	stack: string,
	volumes: readonly {
		name: string;
		stack: string | null;
		nfs: unknown;
		data?: { state: string; name: string } | undefined;
	}[],
	uses: StackUses,
): LiveStackVolume[] {
	const named: LiveStackVolume[] = [];
	const unnamed: (LiveStackVolume & { at: VolumeUse[] })[] = [];
	for (const v of volumes) {
		// an old copy of the app's data is not the app's data
		if (v.data && v.data.state !== "used") continue;
		const at = uses.get(v.name);
		if (
			at?.length &&
			ANONYMOUS_VOLUME.test(v.name) &&
			(v.stack === null || v.stack === stack)
		)
			unnamed.push({ name: v.name, nfs: v.nfs !== null, mounts: at, at });
		else if (v.stack === stack)
			named.push({
				name: v.name,
				nfs: v.nfs !== null,
				...(v.data ? { label: v.data.name } : {}),
			});
	}
	// two volumes that would read the same are told apart by their containers, as Files does it
	const words = (v: { at: VolumeUse[] }) => placeWords(v.at[0] as VolumeUse);
	const times = new Map<string, number>();
	for (const v of unnamed) times.set(words(v), (times.get(words(v)) ?? 0) + 1);
	const labelled = unnamed.map(({ at, mounts, ...v }) => ({
		...v,
		mounts: (mounts ?? []).map(({ service, path }) => ({ service, path })),
		label:
			(times.get(words({ at })) ?? 0) > 1
				? unnamedVolumeLabel(
						(at[0] as VolumeUse).container,
						(at[0] as VolumeUse).path,
					)
				: words({ at }),
	}));
	return [
		...named,
		...labelled.sort(
			(a, b) =>
				a.label.localeCompare(b.label, "en", { numeric: true }) ||
				a.name.localeCompare(b.name),
		),
	];
}

// ---- the switches, kept by place ----

/**
 * The switch of a place, in the stored JSON of a stack's backup row (`unnamed`). `name` is the volume last seen there; it is kept
 * beside the typed configuration, which names named volumes only, so that the release before reads the row as it did.
 */
export const UnnamedSwitch = z.object({
	service: z.string().min(1).max(100),
	path: z.string().min(1).max(4096),
	enabled: z.boolean(),
	name: VolumeName,
});
export type UnnamedSwitch = z.infer<typeof UnnamedSwitch>;

/** The stored switches of places; what cannot be read is left out (its default, on, holds). */
export function storedUnnamed(config: unknown): UnnamedSwitch[] {
	const list = (config as { unnamed?: unknown } | null | undefined)?.unnamed;
	if (!Array.isArray(list)) return [];
	return list.flatMap((entry) => {
		const parsed = UnnamedSwitch.safeParse(entry);
		return parsed.success ? [parsed.data] : [];
	});
}

/** The places that are switched on where no container of the service has any volume now: what a backup cannot take. */
export function gonePlaces(
	switches: readonly UnnamedSwitch[],
	uses: StackUses,
): UnnamedSwitch[] {
	const there = new Set([...uses.values()].flat().map(placeKey));
	return switches.filter((s) => s.enabled && !there.has(placeKey(s)));
}

// ---- where a volume was, in the snapshot ----

/** `at:<volume>:<container number>:<service and path>`: a restore tells by it which volume of today a snapshot's one belongs to. */
export const placeTag = (
	name: string,
	use: Pick<VolumeUse, "service" | "path" | "number">,
): string =>
	`at:${name}:${use.number}:${Buffer.from(JSON.stringify([use.service, use.path])).toString("base64url")}`;

export type HeldPlaces = Map<string, (StackVolumePlace & { number: number })[]>;

const Decoded = z.tuple([z.string().min(1).max(100), z.string().min(1)]);

export function placesOfTags(tags: readonly string[]): HeldPlaces {
	const out: HeldPlaces = new Map();
	for (const tag of tags) {
		const [, name, number, coded] =
			/^at:([^:]+):([0-9]{1,6}):([A-Za-z0-9_-]+)$/.exec(tag) ?? [];
		if (!name || !number || !coded) continue;
		let decoded: unknown;
		try {
			decoded = JSON.parse(Buffer.from(coded, "base64url").toString("utf8"));
		} catch {
			continue;
		}
		const parsed = Decoded.safeParse(decoded);
		if (!parsed.success) continue;
		const [service, path] = parsed.data;
		out.set(name, [
			...(out.get(name) ?? []),
			{ service, path, number: Number(number) },
		]);
	}
	return out;
}

/** The unnamed volumes a snapshot holds, each called by its place; two at one place by their containers' numbers too. */
export function heldUnnamed(
	tags: readonly string[],
): { name: string; label: string }[] {
	const held = [...placesOfTags(tags)].flatMap(([name, at]) =>
		VolumeName.safeParse(name).success && at[0] ? [{ name, at: at[0] }] : [],
	);
	const times = new Map<string, number>();
	for (const v of held)
		times.set(placeKey(v.at), (times.get(placeKey(v.at)) ?? 0) + 1);
	return held.map(({ name, at }) => ({
		name,
		label:
			(times.get(placeKey(at)) ?? 0) > 1
				? `${placeWords(at)} (container ${at.number})`
				: placeWords(at),
	}));
}

/**
 * What the app has now of unnamed volumes (switched on, not on the NAS) that a backup holds no copy of, in words: an older
 * backup, or a container since. A volume two services share is held when the backup has it at any of its places.
 */
export function lackingUnnamed(
	volumes: readonly StackBackupVolume[],
	uses: StackUses,
	tags: readonly string[],
): string[] {
	const held = [...placesOfTags(tags).values()];
	const places = new Map<string, string[]>();
	for (const v of volumes) {
		if (!v.mount || !v.enabled || v.nfs || v.gone) continue;
		const words = placeWords(v.mount);
		places.set(words, [...(places.get(words) ?? []), v.name]);
	}
	return [...places].flatMap(([words, names]) => {
		const now = names.flatMap((name) => uses.get(name) ?? []);
		const has = held.filter((at) =>
			at.some((a) => now.some((n) => samePlace(a, n))),
		).length;
		if (has === 0) return [words];
		return has < names.length
			? [`${words} (holds ${has} of ${names.length})`]
			: [];
	});
}

// ---- restoring ----

export interface VolumeRestorePlan {
	/** The name the volume has inside the snapshot (`/data/<from>`). */
	from: string;
	/** The volume of today it goes into (in place); `from` for a copy. */
	into: string;
	/** Where the unnamed volume was; null for a named one, which is restored by its name. */
	place: StackVolumePlace | null;
	/** neod has given the volume another place since: what the app calls it. */
	data?: string;
	/** In place: the containers that hold `into` there, to be asked for again right before anything is moved. */
	at?: VolumeAt[];
}

export const VolumeAt = z.object({
	service: z.string().min(1).max(100),
	path: z.string().min(1).max(4096),
	number: z.number().int().min(0),
});
export type VolumeAt = z.infer<typeof VolumeAt>;

/**
 * Whether the containers that had the volume when the restore was planned still have it at that path. A redeploy in between
 * leaves the old volume behind: it exists, and nothing uses it.
 */
export function stillMounted(
	stack: string,
	containers: readonly ContainerRecord[],
	volume: string,
	at: readonly VolumeAt[],
): boolean {
	const now = stackUses(stack, containers).get(volume) ?? [];
	return (
		at.length > 0 &&
		at.every((a) => now.some((u) => samePlace(u, a) && u.number === a.number))
	);
}

/**
 * Which volume of a snapshot is meant by `requested` (a name of the snapshot, or the volume a service has today), and which volume
 * of today its data goes into: the one the service has at that path now. Where that is not certain, a sentence and nothing else.
 */
export function planVolumeRestore(input: {
	requested: string;
	inPlace: boolean;
	tags: readonly string[];
	uses: StackUses;
	switches: readonly UnnamedSwitch[];
}): VolumeRestorePlan {
	const { requested, uses } = input;
	const held = placesOfTags(input.tags);
	const names = new Set(
		input.tags.filter((t) => t.startsWith("volume:")).map((t) => t.slice(7)),
	);
	const asBefore = { from: requested, into: requested, place: null };
	/** The volumes of the snapshot that were at one of these places. */
	const heldAt = (places: readonly StackVolumePlace[]) =>
		[...held].filter(([, at]) =>
			at.some((a) => places.some((p) => samePlace(a, p))),
		);

	let from = requested;
	if (!names.has(requested)) {
		const now: (StackVolumePlace & { number?: number })[] =
			uses.get(requested) ?? input.switches.filter((s) => s.name === requested);
		const found = heldAt(now);
		const sameNumber = found.filter(([, at]) =>
			at.some((a) => now.some((n) => samePlace(a, n) && n.number === a.number)),
		);
		// the volume of another container's number is only meant when there is no choice on either side: replicas hold different data
		const alone =
			!uses.has(requested) ||
			![...uses].some(
				([name, list]) =>
					name !== requested &&
					list.some((u) => now.some((n) => samePlace(u, n))),
			);
		const pick =
			sameNumber.length === 1
				? sameNumber[0]
				: found.length === 1 && alone
					? found[0]
					: undefined;
		if (pick) from = pick[0];
		else if (ANONYMOUS_VOLUME.test(requested)) {
			const place = now[0];
			const what = place
				? `the unnamed volume ${placeWords(place)}`
				: "that unnamed volume";
			if (found.length === 1 && place?.number !== undefined)
				throw new VolumePlaceError(
					"NOT_FOUND",
					`This backup holds no volume of container ${place.number} of ${place.service} at ${place.path}. Choose another backup.`,
				);
			throw new VolumePlaceError(
				found.length > 1 ? "CONFLICT" : "NOT_FOUND",
				found.length > 1
					? `This backup holds several volumes of ${what} and neod cannot tell which one is meant. Restore the whole stack as a copy.`
					: `This backup holds no copy of ${what}. Choose another backup.`,
			);
		}
	}

	const was = held.get(from);
	const place = was?.[0];
	if (!was || !place) return asBefore;
	const at = { service: place.service, path: place.path };
	if (!input.inPlace) return { from, into: from, place: at };

	const live = [...uses].filter(([, list]) =>
		list.some((u) => was.some((p) => samePlace(u, p))),
	);
	const exact = [requested, from].find((n) =>
		live.some(([name]) => name === n),
	);
	// every container that has it at any of the places it was: a volume two services share may have lost the first of them
	const placed = (into: string): VolumeRestorePlan => ({
		from,
		into,
		place: at,
		at: (uses.get(into) ?? [])
			.filter((u) => was.some((p) => samePlace(u, p)))
			.map(({ service, path, number }) => ({ service, path, number })),
	});
	if (exact) return placed(exact);
	if (live.length === 0)
		throw new VolumePlaceError(
			"NOT_FOUND",
			`${at.service} has no volume at ${at.path} now, so there is nothing to restore into. Nothing was changed. Restore this volume as a copy, or deploy the app so that it has one there again.`,
		);
	const sameNumber = live.filter(([, list]) =>
		list.some((u) => was.some((p) => samePlace(u, p) && p.number === u.number)),
	);
	const target =
		sameNumber.length === 1
			? sameNumber[0]
			: live.length === 1 && heldAt(was).length === 1
				? live[0]
				: undefined;
	if (!target)
		throw new VolumePlaceError(
			"CONFLICT",
			`neod cannot tell which volume of ${at.service} at ${at.path} this one belongs to now. Nothing was changed. Restore it as a copy.`,
		);
	return placed(target[0]);
}

/**
 * The name of the copy of an unnamed volume: the stack, the service and the path in words, four characters that keep two volumes
 * apart (never the random name), and the stamp. At most 64 characters, as a volume name may be.
 */
export function copyVolumeName(
	stack: string,
	place: StackVolumePlace,
	from: string,
	stamp: string,
): string {
	const words = `${stack}-${place.service}-${place.path}`
		.replace(/[^a-zA-Z0-9_.]+/g, "-")
		.replace(/^[-_.]+/, "")
		.slice(0, 36)
		.replace(/-+$/, "");
	const apart = createHash("sha256")
		.update(`${placeKey(place)}\0${from}`)
		.digest("hex")
		.slice(0, 4);
	return `${words || "volume"}-${apart}-restored-${stamp}`;
}
