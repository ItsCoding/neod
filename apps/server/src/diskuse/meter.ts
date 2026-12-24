import type { DiskCounterGroup, DiskCounters } from "@neo/shared";
import { z } from "zod";

// What happened between two looks at a box. Pure: the last raw counters come in, the new ones go out with the intervals between.
//
// The bytes of a drive are its own delta in /proc/diskstats. The bytes of a cgroup are its reads on the drives and its writes on
// the drives and on dm-crypt devices (an encrypted write reaches the drive by a kernel thread, outside the cgroup). What a slice
// has over what is in it, and what the drives have over the slices, are the rest rows. A rest below zero (the counters are read
// milliseconds apart) is kept as a debt and taken off what comes next, so the rows add up to the drives and none is negative.

/** A wall clock that moved this much more or less than the uptime was set. */
const CLOCK_SLACK_MS = 5 * 60_000;
/** A reading is held back this long at most. */
const HOLD_MAX_MS = 3_600_000;
/** At most this much time is filled in behind a reading. */
const FILL_MAX_MS = 31 * 86_400_000;
/** No drive and no program moves more than this: a reading that says so is wrong (a box's answer is input from outside). */
const BYTES_PER_SECOND_MAX = 20e9;
/** The least time the limit is worked out for, so that two looks close together are not doubted. */
const LIMIT_MIN_SECONDS = 60;
/** Drives that are gone stay known, the last of them up to this many. */
const GONE_KEPT = 32;

const PARENTS = ["system.slice", "machine.slice", "docker"] as const;

const Count = z.number().int().min(0);
const Bytes = z.strictObject({ read: Count, write: Count });
export type Bytes = z.infer<typeof Bytes>;

/** The counting's own state (`disk_count_state.state`), parsed again when it is loaded. */
export const MeterState = z.strictObject({
	bootId: z.string(),
	uptimeMs: Count,
	wallMs: z.number().int(),
	/** By kernel name. A drive that is gone stays, so that it is known by its `seq` when it was only not read. */
	disks: z.record(z.string(), z.strictObject({ seq: Count, ...Bytes.shape })),
	/** By path: the inode, and per device the bytes read and written. */
	groups: z.record(
		z.string(),
		z.strictObject({
			id: Count,
			io: z.record(z.string(), z.tuple([Count, Count])),
		}),
	),
	debt: z.strictObject({ ended: Bytes, host: Bytes, system: Bytes }),
	truncated: z.boolean(),
	/** A reading that the clock made doubtful, waiting for one that agrees. */
	held: z
		.strictObject({
			bootId: z.string(),
			uptimeMs: Count,
			wallMs: z.number().int(),
			sinceUptimeMs: Count,
		})
		.nullable(),
});
export type MeterState = z.infer<typeof MeterState>;

export interface MeterDrive extends Bytes {
	name: string;
}

export interface MeterGroup extends Bytes {
	path: string;
}

export interface MeterInterval {
	from: number;
	to: number;
	/** The box did not run: the time counts as covered, and nothing was read or written. */
	off: boolean;
	drives: MeterDrive[];
	/** The cgroups with a name of their own that did something. */
	groups: MeterGroup[];
	/** "Ended containers and builds". */
	endedRest: Bytes;
	/** "Other programs of the host": the services of a box whose cgroups have no counters. */
	hostRest: Bytes;
	/** "Not from one app". */
	systemRest: Bytes;
}

export interface MeterStep {
	state: MeterState;
	intervals: MeterInterval[];
	/** The clock moved: nothing was consumed, the state only remembers that it waits. */
	held: boolean;
	/** The reading said more than can be true: it was consumed, and its interval counts no bytes. */
	refused?: boolean;
}

const zero = (): Bytes => ({ read: 0, write: 0 });
const plus = (a: Bytes, b: Bytes): void => {
	a.read += b.read;
	a.write += b.write;
};
const minus = (a: Bytes, b: Bytes): void => {
	a.read -= b.read;
	a.write -= b.write;
};
const since = (now: number, before: number | undefined): number =>
	before === undefined ? now : Math.max(0, now - before);
/** A sum of bytes, never past the largest exact number. */
export const addBytes = (a: number, b: number): number =>
	Math.min(Number.MAX_SAFE_INTEGER, a + b);

/** What is there now, and of what is gone the last `GONE_KEPT`: a box must not make the state grow without end. */
export function keepRecent<T>(
	record: Record<string, T>,
	present: ReadonlySet<string>,
): Record<string, T> {
	const gone = Object.keys(record).filter((key) => !present.has(key));
	const dropped = new Set(gone.slice(0, -GONE_KEPT));
	return Object.fromEntries(
		Object.entries(record).filter(([key]) => !dropped.has(key)),
	);
}

/** A rest that may be below zero, less what was owed: what is left to show, and what is owed now. */
function settle(raw: Bytes, debt: Bytes): Bytes {
	const out = zero();
	for (const key of ["read", "write"] as const) {
		const value = raw[key] - debt[key];
		out[key] = Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, value));
		debt[key] = Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, -value));
	}
	return out;
}

/** Whether the reading is to be held back, and if so what to remember of it. */
function doubt(
	prev: MeterState,
	now: DiskCounters,
	wall: number,
): MeterState["held"] {
	const sameBoot = prev.bootId === now.bootId;
	const apart = (from: { wallMs: number; uptimeMs: number }): number =>
		Math.abs(wall - from.wallMs - (now.uptimeMs - from.uptimeMs));
	// within a boot the clock moves with the uptime; after one it is not before what was last seen
	if (sameBoot ? apart(prev) <= CLOCK_SLACK_MS : wall >= prev.wallMs)
		return null;
	const held = prev.held?.bootId === now.bootId ? prev.held : null;
	if (held) {
		if (sameBoot && apart(held) <= CLOCK_SLACK_MS) return null;
		if (now.uptimeMs - held.sinceUptimeMs >= HOLD_MAX_MS) return null;
	}
	return {
		bootId: now.bootId,
		uptimeMs: now.uptimeMs,
		wallMs: wall,
		sinceUptimeMs: held?.sinceUptimeMs ?? now.uptimeMs,
	};
}

/**
 * The deltas of the cgroups, and what each counts from now on. A cgroup is the same one only with the same path and inode, a
 * line of a device only while the drive under its name is the same one.
 */
function groupDeltas(
	prev: MeterState | null,
	now: DiskCounters,
): { deltas: Map<string, Bytes>; groups: MeterState["groups"] } {
	const sameBoot = prev?.bootId === now.bootId;
	const before = new Map(Object.entries(sameBoot ? prev.groups : {}));
	const replugged = new Set(
		now.disks
			.filter((d) => sameBoot && prev.disks[d.name]?.seq !== d.seq)
			.map((d) => d.name),
	);
	// with a list that was cut short, a cgroup that is new to us may only be new to the list
	const startOnly =
		prev === null || (sameBoot && (prev.truncated || now.truncated));
	const deltas = new Map<string, Bytes>();
	const groups = now.groups.map((g: DiskCounterGroup) => {
		const found = before.get(g.path);
		const known = found?.id === g.id ? found : undefined;
		const io = new Map(Object.entries(known?.io ?? {}));
		const delta = zero();
		for (const line of g.io ?? []) {
			const last = replugged.has(line.dev) ? undefined : io.get(line.dev);
			io.set(line.dev, [line.readBytes, line.writeBytes]);
			if (prev === null || (!known && startOnly)) continue;
			if (line.layer === "disk") delta.read += since(line.readBytes, last?.[0]);
			delta.write += since(line.writeBytes, last?.[1]);
		}
		deltas.set(g.path, delta);
		return [g.path, { id: g.id, io: Object.fromEntries(io) }] as const;
	});
	return { deltas, groups: Object.fromEntries(groups) };
}

function driveDeltas(prev: MeterState, now: DiskCounters): MeterDrive[] {
	// a box's answer that names a drive twice still counts it once
	const disks = new Map(now.disks.map((d) => [d.name, d]));
	return [...disks.values()].map((d) => {
		const known = prev.bootId === now.bootId ? prev.disks[d.name] : undefined;
		const last = known?.seq === d.seq ? known : undefined;
		return {
			name: d.name,
			read: since(d.readBytes, last?.read),
			write: since(d.writeBytes, last?.write),
		};
	});
}

/** The rows of an interval from the deltas. `debt` is paid and grows here. */
function rows(
	now: DiskCounters,
	drives: MeterDrive[],
	deltas: Map<string, Bytes>,
	named: (path: string) => boolean,
	debt: MeterState["debt"],
): Pick<MeterInterval, "groups" | "endedRest" | "hostRest" | "systemRest"> {
	const groups: MeterGroup[] = [];
	const system = zero();
	for (const drive of drives) plus(system, drive);
	const over = new Map<string, Bytes>(PARENTS.map((p) => [p, zero()]));
	// first what the slices and the top hold, then what of it has a name; each path once
	for (const [path, delta] of deltas) {
		const parent = over.get(path);
		if (!parent) continue;
		plus(parent, delta);
		minus(system, delta);
	}
	for (const [path, delta] of deltas) {
		const slash = path.indexOf("/");
		// below anything but the three slices nothing is read, and it is inside what is above it
		const parent = slash === -1 ? system : over.get(path.slice(0, slash));
		if (!parent || over.has(path) || !named(path)) continue;
		if (delta.read > 0 || delta.write > 0) groups.push({ path, ...delta });
		minus(parent, delta);
	}
	const inSystem = now.groups.filter((g) => g.path.startsWith("system.slice/"));
	const uncounted = inSystem.every((g) => g.io === null);
	const slice = over.get("system.slice") ?? zero();
	const ended = over.get("docker") ?? zero();
	if (!uncounted) plus(ended, slice);
	plus(system, over.get("machine.slice") ?? zero());
	return {
		groups,
		endedRest: settle(ended, debt.ended),
		hostRest: settle(uncounted ? slice : zero(), debt.host),
		systemRest: settle(system, debt.system),
	};
}

/** What is older than the time that is filled in is left out, by the share of the interval it has. */
function clip(interval: MeterInterval): MeterInterval {
	const length = interval.to - interval.from;
	if (length <= FILL_MAX_MS) return interval;
	const share = <T extends Bytes>(b: T): T => ({
		...b,
		read: Math.floor((b.read * FILL_MAX_MS) / length),
		write: Math.floor((b.write * FILL_MAX_MS) / length),
	});
	return {
		...interval,
		from: interval.to - FILL_MAX_MS,
		drives: interval.drives.map(share),
		groups: interval.groups.map(share),
		endedRest: share(interval.endedRest),
		hostRest: share(interval.hostRest),
		systemRest: share(interval.systemRest),
	};
}

/**
 * The step from the last reading to this one. `wall` is this server's clock at the reading; how long the interval was comes from
 * the box's uptime. `named` says which cgroups have a name of their own (`appOfGroup`). The first reading only starts.
 */
export function advance(
	prev: MeterState | null,
	now: DiskCounters,
	wall: number,
	named: (path: string) => boolean,
): MeterStep {
	const sameBoot = prev?.bootId === now.bootId;
	if (prev) {
		// an older look at this boot than the one already counted
		if (sameBoot && now.uptimeMs < prev.uptimeMs)
			return { state: prev, intervals: [], held: false };
		const held = doubt(prev, now, wall);
		if (held) return { state: { ...prev, held }, intervals: [], held: true };
	}
	const debt = structuredClone(
		prev?.debt ?? { ended: zero(), host: zero(), system: zero() },
	);
	const { deltas, groups } = groupDeltas(prev, now);
	const state: MeterState = {
		bootId: now.bootId,
		uptimeMs: now.uptimeMs,
		wallMs: wall,
		disks: keepRecent(
			{
				...(sameBoot ? prev.disks : {}),
				...Object.fromEntries(
					now.disks.map((d) => [
						d.name,
						{ seq: d.seq, read: d.readBytes, write: d.writeBytes },
					]),
				),
			},
			new Set(now.disks.map((d) => d.name)),
		),
		groups,
		debt,
		truncated: now.truncated,
		held: null,
	};
	if (!prev) return { state, intervals: [], held: false };

	let drives = driveDeltas(prev, now);
	// the counters of a new boot count from its start
	const counted = sameBoot ? now.uptimeMs - prev.uptimeMs : now.uptimeMs;
	const most = Math.min(
		Number.MAX_SAFE_INTEGER,
		BYTES_PER_SECOND_MAX *
			Math.max(LIMIT_MIN_SECONDS, Math.min(counted, FILL_MAX_MS) / 1000),
	);
	const refused = [...drives, ...deltas.values()].some(
		(d) => d.read > most || d.write > most,
	);
	if (refused) {
		drives = drives.map((d) => ({ name: d.name, ...zero() }));
		deltas.clear();
	}
	const intervals: MeterInterval[] = [];
	let from = wall - (now.uptimeMs - prev.uptimeMs);
	if (!sameBoot) {
		const boot = wall - now.uptimeMs;
		// the clock may stand before the last reading (it was held back for an hour and stayed so)
		from = prev.wallMs > wall ? boot : Math.max(boot, prev.wallMs);
		const offFrom = Math.max(prev.wallMs, wall - FILL_MAX_MS);
		if (boot > offFrom)
			intervals.push({
				from: offFrom,
				to: boot,
				off: true,
				drives: drives.map((d) => ({ name: d.name, ...zero() })),
				groups: [],
				endedRest: zero(),
				hostRest: zero(),
				systemRest: zero(),
			});
	}
	intervals.push(
		clip({
			from,
			to: wall,
			off: false,
			drives,
			...rows(now, drives, deltas, named, debt),
		}),
	);
	return { state, intervals, held: false, refused };
}
