import { type BoxId, NeoError } from "@neo/shared";
import type {
	ContainerRecord,
	DockerDriver,
	DockerEvent,
	ImageRecord,
	NetworkRecord,
	ShellPty,
	VolumeRecord,
} from "../ports.js";
import type { BoxStacks } from "./remote-stacks.js";

// Box 1's Docker and the Docker of the other boxes as one, for what shows and operates containers, images, volumes and networks:
// the lists merge every box, each entry with the box it is on (as box 1 attached it, never as the box says), and a call names the
// box. It is not the default: `host.docker` stays box 1's own driver for everything that is about this server, so that a caller
// that was not changed misses the other boxes instead of acting on their things. The last lists of each box are kept, in memory
// and through `OfflineDockerLists`: a box that is away still shows them, marked offline, and nothing offline counts as running.
// A box never fails a list of the others, and holds it up at most once for the time limit.

/** An entry of a merged list. `seenAt`: when the box last gave this list (null for box 1, and for a list never heard). */
export type Boxed<T> = T & {
	box: BoxId;
	offline: boolean;
	seenAt: number | null;
};

export interface DockerLists {
	containers: ContainerRecord[];
	images: ImageRecord[];
	volumes: VolumeRecord[];
	networks: NetworkRecord[];
}
type Kind = keyof DockerLists;
const KINDS: readonly Kind[] = ["containers", "images", "volumes", "networks"];

/** When each of the lists was last given: they are asked at different times. */
export type SeenAt = Partial<Record<keyof DockerLists, number>>;

export interface OfflineDockerLists {
	load(box: BoxId): { lists: Partial<DockerLists>; seenAt: SeenAt } | null;
	save(box: BoxId, lists: Partial<DockerLists>, seenAt: SeenAt): void;
	forget(box: BoxId): void;
}

/** What the merged driver needs to know of the link to a box. */
export interface DockerBoxLink {
	name: string;
	/** Calls `callback` when the box comes or goes. Returns the way to stop. */
	onChange(callback: () => void): () => void;
}

export type BoxDockerDriver = DockerDriver & {
	shell?(id: string, size: { cols: number; rows: number }): Promise<ShellPty>;
	/** How many rows of each of its lists are not in them (a driver of another box counts them). */
	leftOut?(): Partial<Record<keyof DockerLists, number>>;
	/** Stacks on that box (a driver of another box has them). */
	stacks?: BoxStacks;
};

/** Rows of one list of one box that are not shown. */
export interface LeftOut {
	box: BoxId;
	name: string;
	list: keyof DockerLists;
	count: number;
}

export interface DockerListsOf {
	/** With `all`, stopped containers too. An offline box has only those (nothing of it runs as far as anyone knows). */
	containers(o?: { all?: boolean }): Promise<Boxed<ContainerRecord>[]>;
	images(): Promise<Boxed<ImageRecord>[]>;
	volumes(): Promise<Boxed<VolumeRecord>[]>;
	networks(): Promise<Boxed<NetworkRecord>[]>;
}

export interface FoundContainer {
	box: BoxId;
	record: ContainerRecord;
	offline: boolean;
}

export interface BoxedDocker extends DockerListsOf {
	/** The driver of one box; "local" is box 1's own. A box that is away answers UNAVAILABLE by itself. */
	on(box: BoxId): DockerDriver;
	/** The stack operations of another box. */
	stacksOf(box: BoxId): BoxStacks;
	/** The lists of the other boxes only. */
	readonly remote: DockerListsOf;
	/** What the lists of the other boxes lack, as they were last read (empty with one box). */
	leftOut(): LeftOut[];
	/** Events of every box, each with its box; `resync` when a box comes or goes. */
	watch(listener: (e: DockerEvent & { box: BoxId }) => void): () => void;
	/** The container of another box with this id (12 to 64 hex digits), or null. */
	locate(id: string): Promise<FoundContainer | null>;
	/**
	 * What the log view reads: a container by id on whichever box it is, its logs from there. Lists by project and events stay
	 * box 1's (no app is on another box yet).
	 */
	routed(
		local?: DockerDriver,
		/** The stack of a project name that is on another box: its containers and their events come from there. */
		stackOn?: (project: string) => { box: BoxId; stackId: string } | null,
	): Pick<DockerDriver, "container" | "containers" | "logs" | "watch">;
	attach(box: BoxId, driver: BoxDockerDriver, link: DockerBoxLink): () => void;
	/** The box was removed: its entries leave the lists and its stored lists are forgotten. */
	detach(box: BoxId): void;
	/** The boxes that are attached (not box 1). */
	boxes(): BoxId[];
	nameOf(box: BoxId): string;
	shell(
		box: BoxId,
		id: string,
		size: { cols: number; rows: number },
	): Promise<ShellPty>;
	setOfflineStore(store: OfflineDockerLists): void;
	setLog(log: (message: string) => void): void;
}

interface State {
	last: unknown[];
	/** Whether this list is known at all: the box gave it once, or it was stored. */
	known: boolean;
	failing: boolean;
	listing: Promise<void> | null;
	askedAt: number;
	seenAt: number | null;
}

interface Attached {
	driver: BoxDockerDriver;
	link: DockerBoxLink;
	offLink: () => void;
	lists: Record<Kind, State>;
	storedAt: number;
}

const LIST_TIMEOUT_MS = 5000;
/** An unchanged list is written again after this long, so that the time seen is about right after a restart. */
const STORE_AGAIN_MS = 60_000;
const RUNNING = new Set(["running", "paused", "restarting"]);

const fetchers: Record<Kind, (d: DockerDriver) => Promise<unknown[]>> = {
	containers: (d) => d.containers({ all: true }),
	images: (d) => d.images(),
	volumes: (d) => d.volumes(),
	networks: (d) => d.networks(),
};

export function createBoxedDocker(o: {
	/** Box 1's own driver (a function: the app may replace parts of it). */
	local: () => DockerDriver;
	offline?: OfflineDockerLists;
	log?: (message: string) => void;
	listTimeoutMs?: number;
	now?: () => number;
}): BoxedDocker {
	let offline = o.offline;
	let log = o.log ?? (() => {});
	const timeoutMs = o.listTimeoutMs ?? LIST_TIMEOUT_MS;
	const now = o.now ?? Date.now;
	const attached = new Map<BoxId, Attached>();
	const listeners = new Set<(e: DockerEvent & { box: BoxId }) => void>();
	const subscriptions = new Map<
		(e: DockerEvent & { box: BoxId }) => void,
		Map<BoxId, () => void>
	>();

	const emit = (event: DockerEvent & { box: BoxId }): void => {
		for (const listener of [...listeners]) {
			try {
				listener(event);
			} catch {
				// a broken listener must not stop the others
			}
		}
	};

	const subscribe = (
		listener: (e: DockerEvent & { box: BoxId }) => void,
		box: BoxId,
		driver: DockerDriver,
	): void => {
		const mine = subscriptions.get(listener);
		if (!mine || mine.has(box)) return;
		mine.set(
			box,
			driver.watch((event) => listener({ ...event, box })),
		);
	};

	const entryOf = (box: BoxId): Attached => {
		const entry = attached.get(box);
		if (!entry) throw new NeoError("NOT_FOUND", "There is no such box");
		return entry;
	};

	function store(box: BoxId, entry: Attached): void {
		const lists: Record<string, unknown[]> = {};
		const seenAt: SeenAt = {};
		for (const kind of KINDS)
			if (entry.lists[kind].known) {
				lists[kind] = entry.lists[kind].last;
				seenAt[kind] = entry.lists[kind].seenAt ?? now();
			}
		try {
			offline?.save(box, lists as Partial<DockerLists>, seenAt);
			entry.storedAt = now();
		} catch {
			// the stored copy is a convenience: the list itself does not fail with it
		}
	}

	function answered(
		box: BoxId,
		entry: Attached,
		state: State,
		fresh: unknown[],
	): void {
		// the box was removed while it answered
		if (attached.get(box) !== entry) return;
		const wasFailing = state.failing;
		const same =
			state.known && JSON.stringify(fresh) === JSON.stringify(state.last);
		state.last = fresh;
		state.known = true;
		state.failing = false;
		state.seenAt = now();
		if (!same || now() - entry.storedAt >= STORE_AGAIN_MS) store(box, entry);
		// an answer that came after the list had gone on without it: the readers ask again
		if (wasFailing) emit({ type: "resync", box });
	}

	function failed(entry: Attached, state: State, why: string): void {
		if (state.failing) return;
		// said once per box, not once per list
		if (!KINDS.some((kind) => entry.lists[kind].failing))
			log(
				`${entry.link.name} did not give its Docker lists, so the last ones stay: ${why}`,
			);
		state.failing = true;
	}

	function ask(box: BoxId, entry: Attached, kind: Kind): Promise<void> {
		const state = entry.lists[kind];
		if (!state.listing) {
			state.askedAt = Date.now();
			const run = fetchers[kind](entry.driver).then(
				(fresh) => answered(box, entry, state, fresh),
				(error: unknown) =>
					failed(
						entry,
						state,
						error instanceof NeoError
							? `${error.code}: ${error.message.slice(0, 200)}`
							: "the box answered in a way that could not be read",
					),
			);
			const tracked: Promise<void> = run.finally(() => {
				if (state.listing === tracked) state.listing = null;
			});
			state.listing = tracked;
		}
		return state.listing;
	}

	/** One box's part of a list: never throws and never waits longer than the limit. */
	async function listBox<K extends Kind>(
		box: BoxId,
		entry: Attached,
		kind: K,
	): Promise<Boxed<DockerLists[K][number]>[]> {
		const state = entry.lists[kind];
		// a box that already failed is never waited for again: it is asked in the background, and its answer says `resync`
		if (state.failing) void ask(box, entry, kind);
		else {
			let timer: ReturnType<typeof setTimeout> | undefined;
			const timeout = new Promise<"timeout">((resolve) => {
				timer = setTimeout(() => resolve("timeout"), timeoutMs);
				timer.unref?.();
			});
			const result = await Promise.race([ask(box, entry, kind), timeout]);
			clearTimeout(timer);
			// a box that has answered before and is only slow is away when its request has been silent twice the limit
			if (
				result === "timeout" &&
				!(state.known && Date.now() - state.askedAt < 2 * timeoutMs)
			)
				failed(
					entry,
					state,
					`no answer within ${Math.round((2 * timeoutMs) / 1000)} seconds`,
				);
		}
		// removed while it was waited for: it has no name any more, and nothing of it is left
		if (attached.get(box) !== entry) return [];
		return (state.last as object[]).map((item) => ({
			...item,
			box,
			offline: state.failing,
			seenAt: state.seenAt,
		})) as Boxed<DockerLists[K][number]>[];
	}

	const fromBoxes = async <K extends Kind>(
		kind: K,
	): Promise<Boxed<DockerLists[K][number]>[]> =>
		(
			await Promise.all(
				[...attached].map(([box, entry]) => listBox(box, entry, kind)),
			)
		).flat() as Boxed<DockerLists[K][number]>[];

	const remote: DockerListsOf = {
		async containers(filter) {
			const all = await fromBoxes("containers");
			return filter?.all
				? all
				: all.filter((c) => !c.offline && RUNNING.has(c.state));
		},
		images: () => fromBoxes("images"),
		volumes: () => fromBoxes("volumes"),
		networks: () => fromBoxes("networks"),
	};

	const ofLocal = <T>(items: T[]): Boxed<T>[] =>
		items.map((item) => ({
			...item,
			box: "local",
			offline: false,
			seenAt: null,
		}));

	const merged = async <T>(
		local: Promise<T[]>,
		others: Promise<Boxed<T>[]>,
	): Promise<Boxed<T>[]> => {
		const [mine, theirs] = await Promise.all([local, others]);
		return [...ofLocal(mine), ...theirs];
	};

	async function locate(id: string): Promise<FoundContainer | null> {
		const search = (list: Boxed<ContainerRecord>[]): FoundContainer | null => {
			const hits = list.filter((c) => c.id.startsWith(id));
			const hit = hits.find((c) => !c.offline) ?? hits[0];
			if (!hit) return null;
			const { box, offline: away, seenAt: _seen, ...record } = hit;
			return { box, record, offline: away };
		};
		if (attached.size === 0) return null;
		const kept = [...attached].flatMap(([box, entry]) =>
			(entry.lists.containers.last as ContainerRecord[]).map((c) => ({
				...c,
				box,
				offline: entry.lists.containers.failing,
				seenAt: entry.lists.containers.seenAt,
			})),
		);
		// a kept entry says which box; a new container is only known once the boxes are asked
		return search(kept) ?? search(await remote.containers({ all: true }));
	}

	/** Which box a container the log view asked about is on (filled by `routed().container`). */
	const where = new Map<string, BoxId>();

	const self: BoxedDocker = {
		on: (box) => (box === "local" ? o.local() : entryOf(box).driver),
		stacksOf: (box) => {
			const { driver, link } = entryOf(box);
			if (!driver.stacks)
				throw new NeoError(
					"UNAVAILABLE",
					`Stacks on ${link.name} are not available`,
				);
			return driver.stacks;
		},
		remote,
		leftOut: () =>
			[...attached].flatMap(([box, entry]) =>
				Object.entries(entry.driver.leftOut?.() ?? {}).map(([list, count]) => ({
					box,
					name: entry.link.name,
					list: list as keyof DockerLists,
					count,
				})),
			),
		containers: (filter) =>
			merged(o.local().containers(filter), remote.containers(filter)),
		images: () => merged(o.local().images(), remote.images()),
		volumes: () => merged(o.local().volumes(), remote.volumes()),
		networks: () => merged(o.local().networks(), remote.networks()),
		watch(listener) {
			listeners.add(listener);
			subscriptions.set(listener, new Map());
			subscribe(listener, "local", o.local());
			for (const [box, entry] of attached)
				subscribe(listener, box, entry.driver);
			return () => {
				listeners.delete(listener);
				for (const off of subscriptions.get(listener)?.values() ?? []) off();
				subscriptions.delete(listener);
			};
		},
		locate,
		routed: (local = o.local(), stackOn) => ({
			async container(id) {
				const mine = await local.container(id);
				if (mine) return mine;
				const found = await locate(id);
				if (!found) return null;
				where.set(found.record.id, found.box);
				return found.record;
			},
			async containers(filter) {
				const on = filter?.project ? stackOn?.(filter.project) : null;
				if (!on) return await local.containers(filter);
				const list = (await self.on(on.box).containers(filter)).filter(
					(c) => c.labels["dev.neo.stack"] === on.stackId,
				);
				for (const c of list) where.set(c.id, on.box);
				return list;
			},
			watch(listener) {
				if (!stackOn) return local.watch(listener);
				// a container of a stack on another box that starts later is followed too
				return self.watch(listener);
			},
			logs(ids, opts, onLine) {
				const byBox = new Map<BoxId, string[]>();
				for (const id of ids) {
					const box = where.get(id) ?? "local";
					byBox.set(box, [...(byBox.get(box) ?? []), id]);
				}
				if (byBox.size === 0) return local.logs(ids, opts, onLine);
				const handles = [...byBox].map(([box, some]) =>
					(box === "local" ? local : self.on(box)).logs(some, opts, onLine),
				);
				if (handles.length === 1) return handles[0] as (typeof handles)[number];
				const done = Promise.all(handles.map((h) => h.done)).then(() => {});
				done.catch(() => {});
				const started = Promise.all(handles.map((h) => h.started)).then(
					() => {},
				);
				started.catch(() => {});
				return {
					stop() {
						for (const h of handles) h.stop();
					},
					done,
					started,
				};
			},
		}),
		attach(box, driver, link) {
			if (box === "local") throw new NeoError("INVALID", "That is this server");
			leave(box);
			const stored = offline?.load(box) ?? null;
			const state = (kind: Kind): State => ({
				last: stored?.lists[kind] ?? [],
				known: stored?.lists[kind] !== undefined,
				failing: false,
				listing: null,
				askedAt: 0,
				seenAt: stored?.seenAt[kind] ?? null,
			});
			const entry: Attached = {
				driver,
				link,
				offLink: link.onChange(() => emit({ type: "resync", box })),
				lists: {
					containers: state("containers"),
					images: state("images"),
					volumes: state("volumes"),
					networks: state("networks"),
				},
				storedAt: 0,
			};
			attached.set(box, entry);
			for (const listener of listeners) subscribe(listener, box, driver);
			emit({ type: "resync", box });
			return () => {
				if (attached.get(box) === entry) leave(box);
			};
		},
		detach(box) {
			leave(box);
			offline?.forget(box);
		},
		boxes: () => [...attached.keys()],
		nameOf: (box) => entryOf(box).link.name,
		async shell(box, id, size) {
			const driver = entryOf(box).driver;
			if (!driver.shell)
				throw new NeoError("UNAVAILABLE", "Shells are not available there");
			return await driver.shell(id, size);
		},
		setOfflineStore(store) {
			offline = store;
		},
		setLog(next) {
			log = next;
		},
	};

	function leave(box: BoxId): void {
		const entry = attached.get(box);
		if (!entry) return;
		entry.offLink();
		attached.delete(box);
		for (const [id, owner] of [...where]) if (owner === box) where.delete(id);
		for (const subs of subscriptions.values()) {
			subs.get(box)?.();
			subs.delete(box);
		}
		emit({ type: "resync", box });
	}

	return self;
}
