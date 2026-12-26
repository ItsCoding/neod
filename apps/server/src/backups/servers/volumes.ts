import type { RemoteProject, RemoteStandalone, RemoteVolume } from "@neo/host";
import {
	ANONYMOUS_VOLUME,
	COOLIFY_DEPLOY_DIR,
	RemoteBackupPath,
	ServerContainerConfig,
	ServerProjectConfig,
	ServerUnitChanges,
	VolumeMount,
	volumeWords,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../../db/open.js";
import { setting } from "../../db/schema.js";
import { ItemStore } from "../items/store.js";

// What the volumes and containers of an item are, when their names change by themselves. A volume Docker named itself (64 hex) is new
// at every redeploy, so it is told by the service and the path inside the container that has it; a container Coolify deployed carries
// the time of the deployment in its name. Both are followed here, by the backup, by the daily scan and by a restore.
//
// What is learned for this is kept beside the item, in `setting`, and not in the item's configuration: the release before reads that
// strictly, and after a rollback it must still be able to back the item up.

/** Coolify names what it deploys `<resource id>-<time of the day, 12 digits>`, anew at every deployment. */
const DEPLOYED_NAME = /^([a-z0-9]{16,40})-[0-9]{12}$/;

/** The part of a container's or service's name that a redeploy keeps. */
export const stableName = (name: string): string =>
	DEPLOYED_NAME.exec(name)?.[1] ?? name;

/** The volume of one place keeps at most this many entries of the history. */
const MAX_REMEMBERED = 500;
/** What `serverUnitFields` allows. */
const MAX_UNIT = 100;
const DOCKER_VOLUMES = "/var/lib/docker/volumes";

const Remembered = z.object({
	mounts: z.array(VolumeMount).max(20),
	mountpoint: z.string().nullable(),
});

const Memory = z.object({
	/** Every volume seen for the item, by name, also names it does not have any more: older backups are matched with it. */
	volumes: z.record(z.string(), Remembered),
	/** Volume names and bind sources found since the settings were last saved. */
	new: z.array(z.string()),
	/** Volume names and bind sources that could not be copied at the last backup or scan. */
	gone: z.array(z.string()),
	/**
	 * What the newest backup holds of what was switched on: volume names, bind sources, the project folder's path. Only a backup
	 * adds to it, a scan only takes out what it no longer sees. Absent: not known, nothing is claimed.
	 */
	copied: z.array(z.string()).optional(),
	/** The backup that wrote `copied` had patterns to leave files out. */
	copiedExcluding: z.boolean().optional(),
	/**
	 * When a backup wrote `copied`. A good run that began after it came from a neod that does not keep the list (this one was
	 * rolled back for a while): the list says nothing then.
	 */
	copiedAt: z.number().optional(),
	/** How many volumes and bind mounts did not fit into the item. */
	over: z.number().int().nonnegative().optional(),
	/** Paths in the mirror of replaced volumes: removed once a backup of the new state is in the repository. */
	retired: z.array(z.string()),
	changes: ServerUnitChanges.nullable(),
	/** Changes no backup run has said yet: the daily scan may see them first. */
	untold: z.array(z.string()),
});
export type UnitMemory = z.infer<typeof Memory>;

const empty = (): UnitMemory => ({
	volumes: {},
	new: [],
	gone: [],
	retired: [],
	changes: null,
	untold: [],
});

const keyOf = (itemId: string) => `backups.servers.volumes.${itemId}`;

export function readMemory(db: Db, itemId: string): UnitMemory {
	const row = db
		.select()
		.from(setting)
		.where(eq(setting.key, keyOf(itemId)))
		.get();
	const parsed = Memory.safeParse(row?.value);
	return parsed.success ? parsed.data : empty();
}

export function writeMemory(
	db: Db,
	itemId: string,
	memory: UnitMemory,
	now: number,
): void {
	db.insert(setting)
		.values({ key: keyOf(itemId), value: memory, updatedAt: now })
		.onConflictDoUpdate({
			target: setting.key,
			set: { value: memory, updatedAt: now },
		})
		.run();
}

export function removeMemory(db: Db, itemId: string): void {
	db.delete(setting)
		.where(eq(setting.key, keyOf(itemId)))
		.run();
}

/** What a compose project or a container has on the server now, as an item counts it. */
export interface LiveUnit {
	volumes: RemoteVolume[];
	/** The bind mounts a backup may take (the same filter as at the first setup). */
	binds: string[];
}

export function liveUnit(found: RemoteProject | RemoteStandalone): LiveUnit {
	// the digits go also when Coolify's labels could not be read, as they do for the dumps: else every redeploy is a new place
	return {
		volumes: found.volumes.map((v) =>
			v.mounts
				? {
						...v,
						mounts: v.mounts.map((m) => ({
							...m,
							service: m.service === null ? null : stableName(m.service),
						})),
					}
				: v,
		),
		binds: found.bindMounts
			.map((b) => b.source)
			.filter(
				(source) =>
					RemoteBackupPath.safeParse(source).success &&
					!source.endsWith(".sock"),
			),
	};
}

/** Whether two volumes are at a same place: the same service and the same path inside its container. */
export const samePlace = (
	a: readonly VolumeMount[] | undefined,
	b: readonly VolumeMount[] | undefined,
): boolean =>
	(a ?? []).some((x) =>
		(b ?? []).some((y) => x.service === y.service && x.path === y.path),
	);

/** Where a volume that is gone was: what is remembered, else next to the volumes that are there. */
export function volumePath(
	name: string,
	memory: UnitMemory,
	live: LiveUnit,
): string {
	const known = memory.volumes[name]?.mountpoint;
	if (known) return known;
	for (const v of live.volumes) {
		const tail = `/${v.name}/_data`;
		if (v.mountpoint?.endsWith(tail))
			return `${v.mountpoint.slice(0, -tail.length)}/${name}/_data`;
	}
	return `${DOCKER_VOLUMES}/${name}/_data`;
}

/** Adds what is seen now to the history (the names of before stay). */
export function remember(memory: UnitMemory, live: LiveUnit): UnitMemory {
	const volumes = { ...memory.volumes };
	for (const v of live.volumes) {
		const before = volumes[v.name];
		delete volumes[v.name];
		// what a restore or a clean-up may one day use is held to what a backup may copy: never `/`
		const mountpoint = RemoteBackupPath.safeParse(v.mountpoint).data;
		volumes[v.name] = {
			mounts: v.mounts ?? before?.mounts ?? [],
			mountpoint: mountpoint ?? before?.mountpoint ?? null,
		};
	}
	const names = Object.keys(volumes);
	for (const name of names.slice(0, Math.max(0, names.length - MAX_REMEMBERED)))
		delete volumes[name];
	return { ...memory, volumes };
}

type Volume = { name: string; enabled: boolean };
type Bind = { source: string; enabled: boolean };

const listed = (words: readonly string[]) => words.join("; ").slice(0, 600);

/**
 * The one rule, for a backup and a scan: what the item lists against what the server has now.
 *
 * - A volume that is there keeps its entry.
 * - An unnamed volume that is gone is replaced by what is at its place (service and path) now; the new one takes its switch (off only
 *   when every entry of that place was off). With nothing at its place it stays, and counts as missing.
 * - Unnamed entries saved before places were learned are replaced by the unnamed volumes the item does not know only at the first
 *   look, and only when there are as many of the one as of the other. Otherwise they stay and count as missing: nothing is guessed.
 * - A named volume that is gone stays and counts as missing.
 * - A volume or bind mount the item does not list is added, switched on.
 */
export function reconcile(input: {
	volumes: readonly Volume[];
	bindMounts: readonly Bind[];
	projectDir?: { path: string } | null | undefined;
	memory: UnitMemory;
	live: LiveUnit;
}): {
	volumes: Volume[];
	bindMounts: Bind[];
	memory: UnitMemory;
	/** What changed, for the run's log and the item. */
	lines: string[];
} {
	const { live, memory } = input;
	const there = new Map(live.volumes.map((v) => [v.name, v]));
	const stored = new Set(input.volumes.map((v) => v.name));
	const fresh = live.volumes.filter((v) => !stored.has(v.name));
	const placesOf = (name: string) =>
		there.get(name)?.mounts ?? memory.volumes[name]?.mounts;
	const words = (name: string) => volumeWords({ name, mounts: placesOf(name) });

	/** For a new volume: the switches of the entries at its place, and whether one of those went. */
	const before = new Map<string, { enabled: boolean[]; follows: boolean }>();
	const inherit = (name: string, enabled: boolean, follows: boolean) => {
		const at = before.get(name) ?? { enabled: [], follows: false };
		at.enabled.push(enabled);
		at.follows ||= follows;
		before.set(name, at);
	};

	const gone: Volume[] = [];
	const unplaced: Volume[] = [];
	const removed: Volume[] = [];
	const superseded: string[] = [];
	for (const entry of input.volumes) {
		const found = there.get(entry.name);
		if (found) {
			// both of a rolling update, or one replica more: the new one is switched like the one beside it
			for (const v of fresh)
				if (samePlace(v.mounts, found.mounts))
					inherit(v.name, entry.enabled, false);
			continue;
		}
		if (!ANONYMOUS_VOLUME.test(entry.name)) {
			gone.push(entry);
			continue;
		}
		const places = memory.volumes[entry.name]?.mounts;
		if (!places?.length) {
			unplaced.push(entry);
			continue;
		}
		const here = live.volumes.filter((v) => samePlace(v.mounts, places));
		if (here.length === 0) {
			gone.push(entry);
			continue;
		}
		removed.push(entry);
		const successors = here.filter((v) => !stored.has(v.name));
		for (const v of successors) inherit(v.name, entry.enabled, true);
		if (successors.length === 0) superseded.push(words(entry.name));
	}

	const unknown = fresh.filter(
		(v) => ANONYMOUS_VOLUME.test(v.name) && !before.has(v.name),
	);
	// entries without a place are told apart by their number only, and only while they can be the ones of the redeploy before
	const firstLook =
		Object.keys(memory.volumes).length === 0 && memory.gone.length === 0;
	const paired = firstLook && unplaced.length === unknown.length;
	const dropped = paired ? unplaced : [];
	if (!paired) gone.push(...unplaced);

	const out = new Set([...removed, ...dropped].map((v) => v.name));
	const volumes: Volume[] = input.volumes.filter((v) => !out.has(v.name));
	const added: string[] = [];
	const addedOff: string[] = [];
	const followed: string[] = [];
	const marks = new Set(memory.new);
	let tooMany = 0;
	for (const v of fresh) {
		if (volumes.length >= MAX_UNIT) {
			tooMany += 1;
			continue;
		}
		const at = before.get(v.name);
		const enabled = at ? at.enabled.some(Boolean) : true;
		volumes.push({ name: v.name, enabled });
		if (at?.follows) {
			followed.push(
				`${words(v.name)}${enabled ? "" : " (still switched off)"}`,
			);
			continue;
		}
		marks.add(v.name);
		(enabled ? added : addedOff).push(words(v.name));
	}

	const bindMounts: Bind[] = [...input.bindMounts];
	const newBinds: string[] = [];
	for (const source of live.binds) {
		if (bindMounts.some((b) => b.source === source)) continue;
		if (bindMounts.length >= MAX_UNIT) {
			tooMany += 1;
			continue;
		}
		bindMounts.push({ source, enabled: true });
		marks.add(source);
		newBinds.push(source);
	}

	const lines: string[] = [];
	if (followed.length > 0)
		lines.push(
			`The app was deployed again, followed to the new volume: ${listed(followed)}`,
		);
	if (superseded.length > 0)
		lines.push(
			`Taken off the list, the app does not use it any more: ${listed(superseded)}`,
		);
	if (dropped.length > 0) {
		const off = dropped.filter((v) => !v.enabled).length;
		const one = dropped.length === 1;
		lines.push(
			`${dropped.length} unnamed ${one ? "volume" : "volumes"} that no container has now ${one ? "was" : "were"} taken off the list; the app has as many new ones, which are included${off === 0 ? "" : `. ${off} of the old ones ${off === 1 ? "was" : "were"} switched off, and neod cannot tell which new one took ${off === 1 ? "its" : "their"} place: switch off what you do not want`}`,
		);
	}
	if (firstLook && !paired && unplaced.length > 0 && unknown.length > 0)
		lines.push(
			`neod cannot tell which new unnamed volume took whose place (on the list without a container: ${unplaced.length}, new: ${unknown.length}), so the old ones stay on the list and the new ones are included. Check what is switched on under What is included`,
		);
	if (added.length > 0) lines.push(`New and included: ${listed(added)}`);
	if (addedOff.length > 0)
		lines.push(
			`New, and switched off like the one beside it: ${listed(addedOff)}`,
		);
	if (newBinds.length > 0)
		lines.push(`New bind mount, included: ${listed(newBinds)}`);
	if (tooMany > 0)
		lines.push(
			`${tooMany} more volumes or bind mounts are not included: an item holds at most ${MAX_UNIT} of each`,
		);

	const next = remember(memory, live);
	const names = new Set([
		...volumes.map((v) => v.name),
		...bindMounts.map((b) => b.source),
	]);
	const retired = new Set(memory.retired);
	for (const v of [...removed, ...dropped])
		retired.add(volumePath(v.name, memory, live));
	// a path that is a volume's again is not to be thrown away
	for (const v of live.volumes) if (v.mountpoint) retired.delete(v.mountpoint);
	const absent = [
		...gone.map((v) => v.name),
		// docker does not say where it is, so it cannot be copied
		...volumes
			.filter((v) => there.get(v.name)?.mountpoint === null)
			.map((v) => v.name),
		// a folder that is gone is seen by the copy only: what it said stays until the next one
		...memory.gone.filter(
			(n) =>
				n === input.projectDir?.path || bindMounts.some((b) => b.source === n),
		),
	];
	return {
		volumes,
		bindMounts,
		lines,
		memory: {
			...next,
			new: [...marks].filter((n) => names.has(n)),
			gone: absent,
			// what was not there is held again only when a backup has taken it
			...(memory.copied
				? { copied: memory.copied.filter((n) => !absent.includes(n)) }
				: {}),
			over: tooMany,
			retired: [...retired],
		},
	};
}

/** The stored part of an item's configuration: names and switches only, which is all the release before reads. */
export function storedUnit<
	T extends {
		volumes: readonly Volume[];
		bindMounts: readonly Bind[];
		changes?: unknown;
		withheld?: unknown;
	},
>(config: T): T {
	const { changes: _changes, withheld: _withheld, ...rest } = config;
	return {
		...rest,
		volumes: config.volumes.map(({ name, enabled }) => ({ name, enabled })),
		bindMounts: config.bindMounts.map(({ source, enabled }) => ({
			source,
			enabled,
		})),
	} as unknown as T;
}

/** An item's configuration as it is shown: where each volume is, what is new and what is gone. */
export function shownUnit<
	T extends { volumes: readonly Volume[]; bindMounts: readonly Bind[] },
>(config: T, memory: UnitMemory) {
	const fresh = new Set(memory.new);
	const gone = new Set(memory.gone);
	const marks = (key: string) => ({
		...(fresh.has(key) ? { isNew: true } : {}),
		...(gone.has(key) ? { gone: true } : {}),
	});
	return {
		...config,
		volumes: config.volumes.map((v) => {
			const mounts = memory.volumes[v.name]?.mounts;
			return { ...v, ...(mounts?.length ? { mounts } : {}), ...marks(v.name) };
		}),
		bindMounts: config.bindMounts.map((b) => ({ ...b, ...marks(b.source) })),
		...(memory.changes ? { changes: memory.changes } : {}),
	};
}

interface Unit {
	volumes?: unknown;
	bindMounts?: unknown;
	projectDir?: unknown;
	paths?: unknown;
}

const folderPaths = (config: Unit): string[] =>
	Array.isArray(config.paths) ? (config.paths as string[]) : [];

/** What is switched on, by the keys of the memory, each with the owner's words for it. */
function switchedOn(
	config: Unit,
	memory: UnitMemory,
): { key: string; words: string }[] {
	const volumes = Array.isArray(config.volumes)
		? (config.volumes as Volume[])
		: [];
	const binds = Array.isArray(config.bindMounts)
		? (config.bindMounts as Bind[])
		: [];
	const dir = config.projectDir as
		| { path: string; enabled: boolean }
		| null
		| undefined;
	return [
		...volumes
			.filter((v) => v.enabled)
			.map((v) => ({
				key: v.name,
				words: volumeWords({
					name: v.name,
					mounts: memory.volumes[v.name]?.mounts,
				}),
			})),
		...binds
			.filter((b) => b.enabled)
			.map((b) => ({ key: b.source, words: `folder ${b.source}` })),
		// a "Folders" item: what was picked is what is switched on
		...folderPaths(config).map((path) => ({
			key: path,
			words: `folder ${path}`,
		})),
		// Coolify's folder of a deployment is gone by design: it is not a part the owner can miss
		...(dir?.enabled && !COOLIFY_DEPLOY_DIR.test(dir.path)
			? [{ key: dir.path, words: "the project folder" }]
			: []),
	];
}

/**
 * An item of the release before has no list of what its backups hold. A backup of that release failed when a volume was missing,
 * so at the first look it is taken to hold what is switched on; what is found or switched on from here on is not in it.
 */
export function seedCopied(memory: UnitMemory, config: Unit): UnitMemory {
	if (
		memory.copied ||
		memory.gone.length > 0 ||
		Object.keys(memory.volumes).length > 0
	)
		return memory;
	return { ...memory, copied: switchedOn(config, memory).map((p) => p.key) };
}

const overWords = (over: number) =>
	`${over} more volumes or folders than the ${MAX_UNIT} of each an item holds`;

/** The entry of `missingUnit` that no switch takes off the list. */
export const isOverLimit = (words: string) =>
	words.endsWith(overWords(0).slice(1));

/**
 * The parts that are switched on and that the newest backup does not hold, or that can no longer be copied, in the owner's words.
 * `all` is every one of them; `gone` those the next backup will not take either.
 */
export function missingUnit(
	config: Unit,
	memory: UnitMemory,
	/** When the newest good backup began. */
	newestAt?: number,
): { all: string[]; gone: string[] } {
	const absent = new Set(memory.gone);
	const stale =
		memory.copiedAt !== undefined &&
		newestAt !== undefined &&
		newestAt > memory.copiedAt;
	const copied = memory.copied && stale ? [] : memory.copied;
	// A picked folder is held by the copy of a folder around it, unless files are left out, by the item now or by the backup
	// that made the copy: a pattern may match the inner one. A record that does not say counts as made with patterns. A volume
	// and a bind mount are held by their own name.
	const { excludes } = config as { excludes?: string[] };
	const nested =
		folderPaths(config).length > 0 &&
		!excludes?.length &&
		memory.copiedExcluding === false;
	const held = (key: string) =>
		!copied ||
		copied.some((c) => c === key || (nested && key.startsWith(`${c}/`)));
	const gone: string[] = [];
	const waiting: string[] = [];
	for (const part of switchedOn(config, memory))
		if (absent.has(part.key)) gone.push(part.words);
		else if (!held(part.key)) waiting.push(part.words);
	if (memory.over) gone.push(overWords(memory.over));
	const clipped = (words: string[]) =>
		words.slice(0, 50).map((word) => word.slice(0, 300));
	return { all: clipped([...gone, ...waiting]), gone: clipped(gone) };
}

/**
 * The container an item stands for, among those Compose did not start: the one of its name, or the one Coolify deployed again under
 * a new name. `ambiguous` is how many there are when neod cannot tell (a deployment is under way).
 */
export function followContainer(
	all: readonly RemoteStandalone[],
	name: string,
): { found: RemoteStandalone | undefined; ambiguous: number } {
	const same = all.find((c) => c.name === name);
	if (same?.running || !DEPLOYED_NAME.test(name))
		return { found: same, ambiguous: 0 };
	const others = all.filter(
		(c) =>
			c.name !== name &&
			c.coolify !== null &&
			DEPLOYED_NAME.test(c.name) &&
			stableName(c.name) === stableName(name),
	);
	const running = others.filter((c) => c.running);
	if (running.length === 1) return { found: running[0], ambiguous: 0 };
	if (running.length > 1)
		return { found: undefined, ambiguous: running.length };
	if (same) return { found: same, ambiguous: 0 };
	return others.length > 1
		? { found: undefined, ambiguous: others.length }
		: { found: others[0], ambiguous: 0 };
}

const withLines = (before: readonly string[], lines: readonly string[]) =>
	[...before.filter((l) => !lines.includes(l)), ...lines].slice(-20);

/**
 * Brings an item up to what the server shows: its volumes and bind mounts, and the name of its container. `found` must have been
 * read in full. The stored configuration is read and written at once, so a switch the owner turned meanwhile is not lost; it is
 * written only when it changes. Null when the item is gone or its configuration cannot be read.
 */
export function refreshUnit(
	db: Db,
	itemId: string,
	found: RemoteProject | RemoteStandalone,
	now: number,
) {
	const items = new ItemStore(db);
	const row = items.get(itemId);
	if (!row) return null;
	const parsed = (
		row.kind === "server-container"
			? ServerContainerConfig
			: ServerProjectConfig
	).safeParse(row.config);
	if (!parsed.success) return null;
	const config = parsed.data as ServerProjectConfig & ServerContainerConfig;
	const lines: string[] = [];
	let { container, dumps } = config;
	if (container !== undefined && "name" in found && found.name !== container) {
		lines.push(
			`The container is called ${found.name} now (it was ${container}): the app was deployed again`,
		);
		dumps = dumps?.map((d) =>
			d.service === container ? { ...d, service: found.name } : d,
		);
		container = found.name;
	}
	const before = seedCopied(readMemory(db, itemId), config);
	const done = reconcile({
		volumes: config.volumes,
		bindMounts: config.bindMounts,
		projectDir: config.projectDir,
		memory: before,
		live: liveUnit(found),
	});
	lines.push(...done.lines);
	const said = lines.map((l) => l.slice(0, 1000));
	const memory =
		said.length > 0
			? {
					...done.memory,
					// the owner's save clears them: until then a later change does not replace an earlier one
					changes: {
						at: now,
						lines: withLines(before.changes?.lines ?? [], said),
					},
					untold: withLines(done.memory.untold, said),
				}
			: done.memory;
	writeMemory(db, itemId, memory, now);
	const next = storedUnit({
		...config,
		...(container !== undefined ? { container } : {}),
		...(dumps !== undefined ? { dumps } : {}),
		volumes: done.volumes,
		bindMounts: done.bindMounts,
	});
	// the owner saved nothing: the time of the last save stays (the schedule's "overdue" counts from it)
	if (JSON.stringify(next) !== JSON.stringify(storedUnit(config)))
		items.update(itemId, { config: next }, row.updatedAt);
	return { config: next, memory, lines };
}
