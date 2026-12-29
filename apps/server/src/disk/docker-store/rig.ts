import type { DockerDriver, HelperClient } from "@neo/host";
import {
	type DataDiskView,
	type DockerPlace,
	type DockerStoreStatus,
	NeoError,
} from "@neo/shared";
import { runMigrations } from "../../db/migrate.js";
import { type Db, openDb } from "../../db/open.js";
import type { JobContext } from "../../jobs/service.js";
import type { DiskRooms } from "../../machines/rooms.js";
import type { DiskNow } from "../data-disks/service.js";
import type { DockerStoreMoveParams } from "./move-job.js";
import { DockerStore, type DockerStoreDeps } from "./service.js";

// A server with Docker and a data disk, for the tests of the move. The host is only a state here, and it is strict: it fails the test
// when Docker is started on a copy that is not whole, or a store it ran on is written to or removed.

export const GB = 1e9;
export const JOB = "abcdefghijkl";

export interface Ctr {
	id: string;
	name: string;
	project: string | null;
	state: string;
	/** Docker starts it by itself. */
	always: boolean;
	exitCode: number | null;
	health: string | null;
	restartCount: number;
	startedAt: number | null;
	/** Started with --rm. */
	autoRemove?: boolean;
}
interface Copy {
	whole: boolean;
	containers: string[];
	images: string[];
}

export class RigHost {
	place: DockerPlace = "system";
	running = true;
	held = false;
	private connected = true;
	/** The disk's store is at Docker's path: only from a start of Docker until the disk goes or Docker is stopped. */
	private shown = false;
	get here(): boolean {
		return this.connected;
	}
	set here(value: boolean) {
		this.connected = value;
		if (!value) this.shown = false;
	}
	readyAt = 0;
	/** What the disk is while it is connected. */
	condition: "ready" | "read-only" = "ready";
	/** What `docker.store.leave` finds: the old copy fits, or not. */
	oldFits = true;
	problem: DockerStoreStatus["problem"] = null;
	free = 900 * GB;
	bytes = 40 * GB;
	driver = "overlayfs";
	version = "29.4.0";
	/** The disk can only be read: nothing on it can be deleted. */
	stuck = false;
	/** An unfinished copy on another disk, disk2, that can only be read. */
	deadDisk2 = false;
	/** How often a container that Docker started ends again right after it was seen running. */
	falls: { id: string; times: number } | null = null;
	readonly calls: string[] = [];
	/** What the host saw that must never be. */
	readonly wrong: string[] = [];
	containers: Ctr[] = [
		ctr("a1", "web", "shop", "running", true),
		ctr("b2", "db", "shop", "running", false),
		ctr("c3", "idle", "tools", "exited", true),
		ctr("d4", "scratch", null, "running", false),
	];
	images = ["sha256:1", "sha256:2"];
	readonly stores = new Map<DockerPlace, Copy>();
	/** Containers that do not start on that place, at every try or at so many. */
	broken: { at: DockerPlace; id: string; times?: number } | null = null;
	/** An image the new place does not have. */
	loses = false;
	/** An old copy on the system disk while Docker runs there on another store. */
	oldCopy = false;

	constructor() {
		this.stores.set("system", this.copyNow());
	}
	private copyNow(): Copy {
		return {
			whole: true,
			containers: this.containers.map((c) => c.id),
			images: [...this.images],
		};
	}

	status(): DockerStoreStatus {
		const inPlace = this.place === "system" || this.shown;
		return {
			place: this.place,
			running: this.running,
			inPlace,
			held: this.held,
			copies: [...this.stores]
				.filter(([place, copy]) => place !== this.place && copy.whole)
				.map(([place]) => place)
				.concat(this.place === "system" && this.oldCopy ? ["system"] : [])
				.sort((a) => (a === "system" ? -1 : 1)),
			rests: [
				...[...this.stores].filter(([, c]) => !c.whole).map(([place]) => place),
				...(this.deadDisk2 ? ["disk2" as const] : []),
			],
			oldFits: this.place !== "system" && this.oldFits,
			problem: this.problem,
		};
	}

	private up(): void {
		if (this.place !== "system" && !this.here)
			throw new NeoError("UNAVAILABLE", "The disk is not connected");
		const store = this.stores.get(this.place);
		if (!store?.whole) this.wrong.push(`Docker ran on a part at ${this.place}`);
		this.running = true;
		this.shown = this.place !== "system";
		this.held = false;
		for (const c of this.containers)
			if (c.always && c.state === "exited" && c.exitCode === 137)
				c.state = "running";
	}

	readonly ops: Record<
		string,
		(
			args: { place: DockerPlace },
			opts?: {
				signal?: AbortSignal;
				onProgress?: (p: { step: string; writtenBytes: number }) => void;
			},
		) => unknown
	> = {
		"docker.store.status": () => this.status(),
		"docker.store.measure": () => ({ bytes: this.bytes }),
		"docker.store.stop": () => {
			this.running = false;
			this.shown = false;
			this.held = true;
			for (const c of this.containers)
				if (c.state === "running" || c.state === "restarting")
					Object.assign(c, { state: "exited", exitCode: 137 });
			this.containers = this.containers.filter((c) => !c.autoRemove);
			return { ok: true };
		},
		"docker.store.copy": ({ place }, opts) => {
			if (this.running) this.wrong.push("copied while Docker ran");
			if (this.stores.has(place))
				this.wrong.push(`wrote over a store at ${place}`);
			if (this.place === "system" && this.oldCopy)
				this.wrong.push("moved away with an old copy there");
			// a cut in the middle leaves this
			this.stores.set(place, { whole: false, containers: [], images: [] });
			opts?.onProgress?.({ step: "copy", writtenBytes: this.bytes / 2 });
			opts?.signal?.throwIfAborted();
			opts?.onProgress?.({ step: "compare", writtenBytes: this.bytes });
			this.stores.set(place, this.copyNow());
			return { ok: true };
		},
		"docker.store.switch": ({ place }) => {
			if (this.running) this.wrong.push("switched while Docker ran");
			if (!this.stores.get(place)?.whole)
				this.wrong.push(`switched to a part at ${place}`);
			this.place = place;
			return { ok: true };
		},
		"docker.store.start": () => {
			this.up();
			return { ok: true };
		},
		"docker.store.leave": () => {
			this.place = "system";
			if (this.oldFits && this.stores.has("system")) return { used: "old" };
			this.stores.set("system", { whole: true, containers: [], images: [] });
			this.containers = [];
			this.images = [];
			return { used: "empty" };
		},
		"docker.store.discard": () => {
			// a whole store that is written to or removed only while every app runs
			if (this.held) this.wrong.push("deleted while Docker was kept stopped");
			if (this.deadDisk2)
				throw new NeoError("CONFLICT", "The disk can only be read now");
			if (this.stuck && [...this.stores.values()].some((c) => !c.whole))
				throw new NeoError("CONFLICT", "The disk can only be read now");
			for (const [place, copy] of this.stores)
				if (!copy.whole) this.stores.delete(place);
			return { ok: true };
		},
		"docker.store.remove": ({ place }) => {
			if (place === this.place) this.wrong.push("removed the store in use");
			this.stores.delete(place);
			if (place === "system") this.oldCopy = false;
			return { ok: true };
		},
	};

	readonly docker = {
		info: async () => ({
			storageDriver: this.driver,
			serverVersion: this.version,
		}),
		containers: async () => {
			this.requireUp();
			const seen = this.containers.map((c) => ({ ...c, stack: c.project }));
			const falling = this.containers.find(
				(c) => c.id === this.falls?.id && c.state === "running",
			);
			if (this.falls && falling && this.place !== "system" && !this.held)
				if (this.falls.times-- > 0)
					Object.assign(falling, { state: "exited", exitCode: 1 });
			return seen;
		},
		images: async () => {
			this.requireUp();
			const all = this.images.map((id) => ({
				id,
				repoTags: [`local/${id.slice(7)}:latest`],
			}));
			return this.loses && this.place !== "system" ? all.slice(1) : all;
		},
		containerAction: async (id: string, action: string) => {
			this.requireUp();
			this.calls.push(`${action} ${id}`);
			const c = this.containers.find((x) => x.id === id);
			if (!c) throw new NeoError("NOT_FOUND", "No such container");
			const { broken } = this;
			if (
				action === "start" &&
				broken?.id === id &&
				broken.at === this.place &&
				(broken.times === undefined || broken.times-- > 0)
			)
				throw new NeoError("CONFLICT", "exec format error");
			c.state = action === "start" ? "running" : "exited";
		},
	} as unknown as DockerStoreDeps["docker"] & DockerDriver;
	private requireUp(): void {
		if (!this.running)
			throw new NeoError("UNAVAILABLE", "Docker does not answer");
	}

	disk(): DataDiskView {
		return {
			slot: "disk1",
			name: "Media",
			path: "/srv/disks/disk1",
			state: this.here ? this.condition : "missing",
			fsType: "ext4",
			encrypted: false,
			locked: false,
			headerCopies: null,
			recoveryKey: null,
			jobId: null,
			connecting: false,
			diskId: "a".repeat(32),
			comesBack: true,
			removable: false,
			driveId: null,
			totalBytes: 1000 * GB,
			freeBytes: this.here ? this.free : null,
			lastMountedAt: null,
		};
	}
	now(): DiskNow {
		return {
			slot: "disk1",
			name: "Media",
			state: this.here ? this.condition : "missing",
			removable: false,
			used: true,
			keyOpen: false,
			readyAt: this.here ? this.readyAt : null,
		};
	}
	/** Which containers run, by name. */
	up2(): string[] {
		return this.containers
			.filter((c) => c.state === "running")
			.map((c) => c.name);
	}
}

const ctr = (
	id: string,
	name: string,
	project: string | null,
	state: string,
	always: boolean,
): Ctr => ({
	id,
	name,
	project,
	state,
	always,
	exitCode: null,
	health: null,
	restartCount: 0,
	startedAt: 1_700_000_000_000,
});

/** neod was killed there: nothing it does afterwards reaches the host. */
export class Cut extends Error {}

export interface Rig {
	db: Db;
	host: RigHost;
	now: { value: number };
	lines: string[];
	made: [string, string][];
	/** Called while the disk of a move is connected. */
	mounting: () => void;
	jobs: { active: { id: string; kind: string; params: unknown }[] };
	/** What other work was promised on the disks; nothing when absent. */
	rooms?: DiskRooms;
	/** neod, started (again) on this host and this database. `cut`: dies at that call to the host, before or after it took effect. */
	neod(cut?: {
		at: number;
		after: boolean;
	}): DockerStore & { reached: boolean };
	run(
		store: DockerStore,
		params?: Partial<DockerStoreMoveParams>,
		signal?: AbortSignal,
	): Promise<void>;
	close(): void;
}

export function storeRig(): Rig {
	const db = openDb(":memory:");
	runMigrations(db);
	const host = new RigHost();
	const now = { value: 1_800_000_000_000 };
	const lines: string[] = [];
	const made: [string, string][] = [];
	const jobs: Rig["jobs"] = { active: [] };
	const rig: Rig = {
		mounting: () => {},
		db,
		host,
		now,
		lines,
		made,
		jobs,
		neod(cut) {
			let calls = 0;
			let dead = false;
			const gate = async <T>(
				name: string,
				run: () => T,
			): Promise<Awaited<T>> => {
				if (dead) throw new Cut();
				calls += 1;
				host.calls.push(name);
				const hit = cut?.at === calls;
				if (hit) {
					dead = true;
					store.reached = true;
					store.notes.change = () => {
						throw new Cut();
					};
					if (!cut.after) throw new Cut();
				}
				const answer = await run();
				if (hit) throw new Cut();
				return answer;
			};
			const store: DockerStore & { reached: boolean } = Object.assign(
				new DockerStore({
					db,
					helper: {
						available: async () => true,
						call: (op: string, args: never, opts: never) =>
							gate(op, () => host.ops[op]?.(args, opts)),
					} as unknown as HelperClient,
					docker: {
						info: () => gate("info", () => host.docker.info()),
						containers: () =>
							gate("containers", () => host.docker.containers({ all: true })),
						images: () => gate("images", () => host.docker.images()),
						containerAction: (id, action) =>
							gate("action", () => host.docker.containerAction(id, action)),
					},
					jobs: {
						activeParams: (kind: string) =>
							jobs.active.filter((j) => j.kind === kind),
						list: () => jobs.active,
						start: async (kind: string, params: unknown) => {
							jobs.active.push({ id: JOB, kind, params });
							return { id: JOB };
						},
					} as unknown as DockerStoreDeps["jobs"],
					disks: () =>
						({
							list: async () => ({
								disks: [host.disk()],
								leftovers: [],
								unreadable: [],
							}),
							lookAt: async () => host.now(),
							ensureMounted: async () => rig.mounting(),
						}) as never,
					stacks: () => ({
						names: () => ["shop", "tools"],
						makeAgain: async (name, how) => {
							made.push([name, how]);
						},
					}),
					systemRoom: async () => ({ total: 500 * GB, free: 300 * GB }),
					reservePercent: () => 10,
					...(rig.rooms ? { rooms: rig.rooms } : {}),
					clock: () => (now.value += 1),
					log: (line) => lines.push(line),
					onError: (what, error) => lines.push(`${what}: ${String(error)}`),
					backWaitMs: 20,
					pollMs: 1,
					steadyMs: 1,
				}),
				{ reached: false },
			);
			return store;
		},
		async run(store, params = {}, signal = new AbortController().signal) {
			await store.run({
				id: JOB,
				params: {
					from: "system",
					to: "disk1",
					fromName: "System disk",
					toName: "Media",
					...params,
				},
				signal,
				step: () => {},
				progress: () => {},
				log: (line: string) => lines.push(line),
				uncancellable: () => {},
			} as unknown as JobContext<DockerStoreMoveParams>);
		},
		close: () => db.$client.close(),
	};
	return rig;
}
