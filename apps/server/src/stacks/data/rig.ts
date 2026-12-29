import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
	ContainerRecord,
	DockerDriver,
	HelperClient,
	MockDocker,
	RunOnceSpec,
} from "@neo/host";
import {
	DATA_FOLDER_THERE,
	type MoveStackDataInput,
	NeoError,
	type StackDataPlace,
} from "@neo/shared";
import { parse } from "yaml";
import type { DataDisks } from "../../disk/data-disks/service.js";
import { DataDiskStore } from "../../disk/data-disks/store.js";
import { createStackDataMoveJob } from "../../jobs/kinds/stack-data-move.js";
import type { JobImpl } from "../../jobs/service.js";
import {
	type RigDisks,
	rigDataDisks,
	rigDisks,
} from "../../machines/places-rig.js";
import { composeProjectOf } from "../layout.js";
import type { StackRow } from "../store.js";
import {
	inlineInput,
	opId,
	type StackHarness,
	stackHarness,
	waitFor,
} from "../test-support.js";
import { DataCopier } from "./copier.js";
import { DataMoves, hasMounted } from "./move.js";

// An app with data, two data disks that come and go, and the move over the mock Docker. Nothing of it touches a real folder of a disk.

export const APP = "shop";
/** Not a folder of the machine the tests run on. */
export const DOCKER_ROOT = "/srv/no-docker-here";
/** A database in a volume, a folder of the stack's own with files, and one service without data. */
export const APP_COMPOSE = `services:
  db:
    image: postgres:16
    volumes:
      - data:/var/lib/postgresql/data
  web:
    image: nginx:1.27
    volumes:
      - ./files:/srv/files
      - data:/shared:ro
  idle:
    image: busybox:1.36
volumes:
  data: {}
`;

/** Every call of the host the moves make goes through this. */
export type Front = (
	name: string,
	next: () => Promise<unknown>,
	args: unknown[],
) => Promise<unknown>;

export interface DataServer {
	h: StackHarness;
	moves: DataMoves;
}

export interface DataRig extends DataServer {
	docker: MockDocker;
	disks: RigDisks;
	/** The folders the helper made. */
	made: Set<string>;
	said: string[];
	errors: string[];
	space: { free: number };
	mounted: string[];
	waiting: Set<string>;
	/** The owner makes neod forget a disk: it is away, and no row tells of it. */
	forget(slot: "disk1" | "disk2"): void;
	/** The disk breaks, neod forgets it, and a new, empty one is set up at its place. */
	replace(slot: "disk1" | "disk2"): void;
	/** The disk that was there first is at its place again. */
	putBack(slot: "disk1" | "disk2"): void;
	/** Folders on a data disk that are not on it any more. */
	gone: Set<string>;
	/** Whether containers of the app ever ran on the old and on the new copy at one time. */
	both: () => boolean;
	again(front?: Front): DataServer;
	row(): StackRow;
	/** `allow`: the owner says yes to what the file asks for. */
	deploy(on?: DataServer, allow?: boolean): Promise<string>;
	move(
		over?: Partial<MoveStackDataInput>,
		on?: DataServer,
	): Promise<ReturnType<StackHarness["jobs"]["get"]>>;
	request(over?: Partial<MoveStackDataInput>): MoveStackDataInput;
	containers(): Promise<ContainerRecord[]>;
	/** What the app's service has at a place inside its container. */
	mountOf(service: string, target: string): Promise<string | null>;
	contentOf(service: string, target: string): Promise<string | null>;
	override(): {
		volumes?: Record<string, { name?: string; driver_opts?: unknown } | null>;
	};
	dispose(): Promise<void>;
}

/** The calls that ask Docker or the helper something or change something there. */
const CALLS = [
	"containers",
	"volumes",
	"createVolume",
	"removeVolume",
	"containerAction",
	"runOnce",
	"compose.up",
	"compose.action",
	"helper.call",
];

const through = <T extends object>(target: T, front: Front, of = ""): T =>
	new Proxy(target, {
		get(on, key) {
			const value = Reflect.get(on, key);
			if (key === "compose") return through(value as object, front, "compose.");
			if (typeof value !== "function") return value;
			if (!CALLS.includes(`${of}${String(key)}`)) return value.bind(on);
			return (...args: unknown[]) =>
				front(`${of}${String(key)}`, async () => value.apply(on, args), args);
		},
	});

/** What lies outside the server: the disks, what the helper made there, and what was said. */
export interface DataWorld {
	disks: RigDisks;
	made: Set<string>;
	said: string[];
	errors: string[];
	space: { free: number };
	/** Other mounts of the host. */
	mounted: string[];
	/** The apps handed to the storage gate. */
	waiting: Set<string>;
	/** The disks the owner made neod forget. */
	forgotten: Set<string>;
	/** Folders on a data disk that are not on it any more. */
	gone: Set<string>;
	helper: HelperClient;
	moved?: ConstructorParameters<typeof DataMoves>[0]["moved"];
}

export function dataWorld(): DataWorld {
	const disks = rigDisks();
	const made = new Set<string>();
	const helper = {
		available: async () => true,
		async call(op: string, args: unknown) {
			if (op !== "datadisk.folder") throw new Error(`not expected: ${op}`);
			const { slot, app } = args as {
				slot: "disk1";
				app: { stack: string; data: string };
			};
			if (disks[slot].state !== "ready")
				throw new NeoError("UNAVAILABLE", "The disk is not connected");
			const path = `/srv/disks/${slot}/neod/apps/${app.stack}/${app.data}`;
			if (made.has(path)) throw new NeoError("CONFLICT", DATA_FOLDER_THERE);
			made.add(path);
			return { ok: true };
		},
	} as unknown as HelperClient;

	return {
		disks,
		made,
		said: [],
		errors: [],
		space: { free: 500e9 },
		mounted: [],
		waiting: new Set(),
		forgotten: new Set(),
		gone: new Set(),
		helper,
	};
}

const rigDisk = (slot: "disk1" | "disk2") => ({
	slot,
	name: slot === "disk1" ? "Films" : "Games",
	diskId: slot.slice(-1).repeat(32),
	fsType: "ext4" as const,
	fsUuid: `0f0f0f0f-0000-4000-8000-00000000000${slot.slice(-1)}`,
	driveId: `ata-SPARE-${slot.slice(-1)}`,
	removable: false,
	origin: "kept" as const,
	createdAt: 1,
});

/** The moves of the apps of a harness. The caller registers their job. */
export function movesOf(
	h: StackHarness,
	world: DataWorld,
	front?: Front,
): DataMoves {
	const { helper, disks, said, errors, space } = world;
	h.host.helper = helper;
	const known = new DataDiskStore(h.db);
	for (const slot of ["disk1", "disk2"] as const)
		if (!known.get(slot) && !world.forgotten.has(slot))
			known.add(rigDisk(slot));
	const real = h.host.docker as MockDocker;
	const docker = (front ? through(real, front) : real) as DockerDriver;
	const moves = new DataMoves({
		db: h.db,
		clock: () => h.now.value,
		stacks: h.service,
		docker,
		helper: front ? through(helper, front, "helper.") : helper,
		jobs: h.jobs,
		copier: new DataCopier({ docker, image: async () => "sha256:worker" }),
		disks: () => rigDataDisks(disks) as unknown as DataDisks,
		space: {
			statfs: async () => ({
				capacityBytes: 1e12,
				availableBytes: space.free,
			}),
			reservePercent: () => 10,
		},
		dockerRoot: DOCKER_ROOT,
		onDisk: async (path) => (world.gone.has(path) ? false : null),
		moved: (id, items) => world.moved?.(id, items),
		waits: (row) => world.waiting.add(row.name),
		mountinfo: async () =>
			world.mounted
				.map((path, i) => `${i + 1} 0 0:${i + 40} / ${path} rw - nfs nas:/x rw`)
				.join("\n"),
		say: (_stack, message) => said.push(message),
		onError: (what) => errors.push(what),
		watchMs: 0,
		waitMs: 0,
	});
	h.service.openMoves = () => moves.open();
	return moves;
}

export async function dataRig(
	opts: {
		compose?: string;
		place?: StackDataPlace;
		/** Deploy the app at once (default). */
		deploy?: boolean;
		running?: boolean;
	} = {},
): Promise<DataRig> {
	const world = dataWorld();
	const { disks, made, said, errors, space } = world;
	let twoCopies = false;
	const make = (front?: Front, over?: StackHarness): DataServer => {
		let moves: DataMoves | null = null;
		const h = stackHarness({
			...(over ? { over } : {}),
			kinds: [
				createStackDataMoveJob(() => moves as DataMoves) as JobImpl<unknown>,
			],
		});
		moves = movesOf(h, world, front);
		return { h, moves };
	};

	const first = make();
	const { h } = first;
	const docker = h.host.docker as MockDocker;
	const servers = [first];
	const row = () => h.service.store.byName(APP) as StackRow;
	const containers = () => docker.containers({ project: APP, all: true });
	const deploy = async (
		on: DataServer = first,
		allow = false,
	): Promise<string> => {
		const start = async (more: object) => {
			const { jobId } = await on.h.service.deploy({
				name: APP,
				opId: opId(),
				acknowledge: [],
				...more,
			} as never);
			await on.h.jobs.ended(jobId);
			const job = on.h.jobs.get(jobId);
			if (job?.state !== "succeeded") throw new Error(job?.message);
			await waitFor(
				() => !on.h.service.busyByName().has(APP),
				"the app is idle",
			);
			return { jobId, result: job.result as Record<string, unknown> | null };
		};
		const { jobId, result } = await start({});
		if (result?.result !== "needs-approval") return jobId;
		if (!allow) throw new Error("the deploy waits for the owner");
		const { risks: acknowledge, riskKeys: shown } = result;
		return (await start({ acknowledge, shown })).jobId;
	};
	const request = (
		over: Partial<MoveStackDataInput> = {},
	): MoveStackDataInput => ({
		opId: opId(),
		name: APP as MoveStackDataInput["name"],
		to: "disk1",
		stop: true,
		...over,
	});
	const mountOf = async (service: string, target: string) => {
		const at = (await containers())
			.find((c) => c.service === service)
			?.mounts?.find((m) => m.target === target);
		return at ? (at.volume ?? at.source) : null;
	};

	for (const image of ["postgres:16", "nginx:1.27", "busybox:1.36"])
		docker.addRegistryImage(image);
	await h.service.create(
		inlineInput(APP, { compose: opts.compose ?? APP_COMPOSE }),
	);
	if (opts.place) first.moves.store.setPlace(row().id, opts.place);

	// asked after everything Docker tells of
	const check = async () => {
		const open = first.moves.notes.list()[0];
		if (!open) return;
		const on = (await containers()).filter((c) => c.state === "running");
		const old = on.some((c) => open.items.some((i) => hasMounted(c, i.from)));
		const next = on.some((c) =>
			open.items.some((i) => i.to && hasMounted(c, i.to)),
		);
		if (old && next) twoCopies = true;
	};
	const stopWatching = docker.watch(() => void check());

	const rig: DataRig = {
		...first,
		docker,
		disks,
		made,
		said,
		errors,
		space,
		mounted: world.mounted,
		waiting: world.waiting,
		forget(slot) {
			disks[slot].state = "missing";
			world.forgotten.add(slot);
			new DataDiskStore(h.db).remove(slot);
		},
		replace(slot) {
			new DataDiskStore(h.db).remove(slot);
			world.forgotten.add(slot);
			new DataDiskStore(h.db).add({
				...rigDisk(slot),
				name: "New disk",
				diskId: "9".repeat(32),
			});
		},
		putBack(slot) {
			new DataDiskStore(h.db).remove(slot);
			new DataDiskStore(h.db).add(rigDisk(slot));
		},
		gone: world.gone,
		both: () => twoCopies,
		again(front) {
			const next = make(front, h);
			servers.push(next);
			return next;
		},
		row,
		deploy,
		request,
		async move(over, on = first) {
			const { jobId } = await on.moves.move(request(over));
			if (jobId === null) return undefined as never;
			await on.h.jobs.ended(jobId);
			return on.h.jobs.get(jobId);
		},
		containers,
		mountOf,
		async contentOf(service, target) {
			const at = await mountOf(service, target);
			return at ? (docker.dataTrees.get(at)?.content ?? null) : null;
		},
		override() {
			const file = h.service.layoutOf(row()).override;
			return existsSync(file)
				? parse(readFileSync(file, "utf8"), { logLevel: "error" })
				: {};
		},
		async dispose() {
			stopWatching();
			for (const s of servers.slice(1)) {
				s.h.service.stop();
				await s.h.jobs.stop();
			}
			await h.close();
		},
	};
	if (opts.deploy !== false) {
		await deploy();
		if (opts.running === false)
			await docker.compose.action(
				composeProjectOf(APP, h.service.layoutOf(row())),
				"stop",
				{ onLine: () => {} },
			);
	}
	return rig;
}

/** What the app has written so far, in each of its places. */
export function fill(rig: DataRig, places: Record<string, string>): void {
	for (const [source, content] of Object.entries(places))
		rig.docker.dataTrees.set(source, {
			files: content.length,
			bytes: content.length * 1000,
			content,
		});
}

/** Containers of somebody else on the same Docker, made from this compose file. */
export async function startOther(
	rig: DataRig,
	text: string,
	noStart = false,
): Promise<void> {
	const file = join(rig.h.dirs.base, "other.yaml");
	writeFileSync(file, text);
	await rig.docker.compose.up(
		{
			name: "other",
			files: [file],
			directory: rig.h.dirs.base,
			envFiles: [],
		} as never,
		{
			pull: "never",
			...(noStart ? { noStart } : {}),
			build: false,
			wait: false,
			waitTimeoutS: 1,
			onLine: () => {},
		},
	);
}

/**
 * Watches from outside which copies were whole at some time: both sides of each comparison that ended well. `lost` tells which of them
 * are gone, or lie there with no app on them and on no list.
 */
export function wholeCopies(rig: DataRig) {
	const whole = new Set<string>();
	const watch: Front = async (name, next, args) => {
		const answer = await next();
		const spec = args[0] as RunOnceSpec | undefined;
		if (name === "runOnce" && spec?.args?.includes("compare"))
			for (const m of spec.mounts ?? [])
				whole.add(m.type === "volume" ? `volume:${m.source}` : m.source);
		return answer;
	};
	const lost = async (): Promise<string[]> => {
		const there = rig.docker.dataTrees.places();
		const { store } = rig.moves;
		const listed = store.olds().map((o) => o.path ?? `volume:${o.volume}`);
		// what an open move has made is known by its note until the move is over
		for (const note of rig.moves.notes.list())
			for (const { to } of note.items)
				if (to) listed.push(to.path ?? `volume:${to.volume}`);
		const used: string[] = [];
		for (const c of await rig.containers())
			for (const m of c.mounts ?? []) {
				const volume = (await rig.docker.volumes()).find(
					(v) => v.name === m.volume,
				);
				used.push(
					m.volume === null
						? m.source
						: (volume?.options.device ?? `volume:${m.volume}`),
				);
			}
		for (const r of store.allRows())
			if (r.volume !== null) used.push(r.path ?? `volume:${r.volume}`);
		return [...whole].filter(
			(at) =>
				!there.includes(at) || !(listed.includes(at) || used.includes(at)),
		);
	};
	return { whole, watch, lost };
}
