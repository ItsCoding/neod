import { hostname as osHostname } from "node:os";
import {
	type MemoryInvite,
	type MemoryLocation,
	type MemoryReceiving,
	NeoError,
} from "@neo/shared";
import type { FastifyInstance } from "fastify";
import type { TokenService } from "../api-tokens/service.js";
import type { Db } from "../db/open.js";
import type { JobService } from "../jobs/service.js";
import type { SecretStore } from "../secrets/store.js";
import type { StorageService } from "../storage/service.js";
import {
	applyDecisions,
	createDecisionLog,
	type DecisionLog,
} from "./decisions.js";
import { createDevices, type Devices } from "./devices.js";
import { createExport, type MemoryExport } from "./export.js";
import { createKeep, type Keep } from "./keep.js";
import { createProjectKeys } from "./keys.js";
import {
	createLocations,
	type LocationDeps,
	type MemoryLocations,
	type MemoryNas,
	memoryDirs,
} from "./location.js";
import { createMemoryMachines, type MemoryMachines } from "./machines.js";
import { createMoveJob } from "./move-job.js";
import type { MemoryNasBind } from "./nas-bind.js";
import {
	type MemoryPluginDeps,
	registerMemoryPluginRoute,
} from "./plugin-route.js";
import { createProjects, type Projects } from "./projects.js";
import {
	createRawStore,
	type RawSession,
	type RawStore,
	type RawStoreDeps,
} from "./raw-store.js";
import { createRemoval, type Removal } from "./remove.js";
import {
	type MemoryLimits,
	type MemoryRouteDeps,
	registerMemoryRoute,
} from "./route.js";
import { createViews, type MemoryViews } from "./views.js";

// Memory's parts, put together in one place. Nothing here runs while the feature `memory` is off: no folder, no key, no
// route and no timer.

export interface MemoryDeps {
	db: Db;
	secrets: Pick<SecretStore, "get" | "put" | "delete">;
	tokens: TokenService;
	clock: () => number;
	/** `NEO_MEMORY_DIR` (`/var/lib/neo/memory`); the other folders of Memory are beside it. */
	dir: string;
	/** The NAS shares; absent when this server has none. */
	nas?: MemoryNas & Partial<Pick<StorageService, "registerUser">>;
	/** The job system, for the move. */
	jobs?: Pick<JobService, "register" | "start" | "list" | "cancel">;
	/** The root helper's bind of the NAS folder (the real host). */
	nasBind?: MemoryNasBind;
	hostname?: () => string;
	log?: (message: string, detail?: Record<string, unknown>) => void;
	limits?: Partial<MemoryLimits>;
	/** For tests: see `RawStoreDeps.write`. */
	write?: RawStoreDeps["write"];
	/** For tests: see `LocationDeps`. */
	nasLimitMs?: number;
	statfs?: LocationDeps["statfs"];
}

export interface Memory {
	devices: Devices;
	/** The machines neod manages, which get their access with the plugin. */
	machines: MemoryMachines;
	projects: Projects;
	raw: RawStore;
	places: MemoryLocations;
	/** The raw folder on neod's disk and the ones beside it (deletions, index, model). */
	dirs: ReturnType<typeof memoryDirs>;
	/** Deleting writes its records here first (`decisions.record`). */
	decisions: DecisionLog;
	/** Deleting for good: by project, computer, age, everything, or a whole project. */
	removal: Removal;
	/** The keep time and its daily round. */
	keep: Keep;
	/** What the app reads. */
	views: MemoryViews;
	export: MemoryExport;
	/** Starts the move as a job; returns its id. Throws `NeoError` (no NAS set up, already there, a move runs). */
	startMove(to: MemoryLocation): Promise<string>;
	/** Ends a move: everything stays where it was. */
	stopMove(): Promise<void>;
	receiving: {
		/** Whether the device routes take anything at all: false while the list of decisions is not to be trusted. */
		open(): boolean;
		/** For the overview, with the reasons that end by themselves (disk, NAS). */
		state(): Promise<MemoryReceiving>;
		/** The owner saw the answers after a list was lost or damaged: the list starts anew. */
		confirm(): void;
	};
	/** A one-time code for "Add a computer", as the command to run there. */
	invite(origin: string): MemoryInvite;
	/** Called after rows of a session were stored; returns the way to stop. */
	onStored(listener: (session: RawSession) => void): () => void;
	/** Goes on with a move that was cut off and starts the keep rounds. Call once the server runs. */
	start(): void;
	stop(): void;
	route: Omit<MemoryRouteDeps, "originAllowed" | "peerAddress" | "clientIp">;
}

export function createMemory(deps: MemoryDeps): Memory {
	const { db, tokens, clock, log } = deps;
	const dirs = memoryDirs(deps.dir);
	const decisions = createDecisionLog(dirs.deletions, log);
	const record = (decision: Parameters<DecisionLog["record"]>[0]) =>
		void decisions.record(decision);
	const places = createLocations({
		db,
		clock,
		dir: deps.dir,
		nas: deps.nas,
		bind: deps.nasBind,
		hostname: deps.hostname ?? osHostname,
		nasLimitMs: deps.nasLimitMs,
		statfs: deps.statfs,
		log,
	});
	const raw = createRawStore({
		db,
		keys: createProjectKeys(deps.secrets),
		places,
		write: deps.write,
		log,
	});
	const devices = createDevices({
		db,
		tokens,
		clock,
		record,
		first() {
			try {
				decisions.begin(clock());
			} catch (error) {
				// without a list the next look finds receiving closed
				log?.("memory: the list of decisions could not be started", {
					code: (error as NodeJS.ErrnoException).code ?? "unknown",
				});
			}
		},
	});
	const projects = createProjects({ db, clock, record });
	const listeners = new Set<(session: RawSession) => void>();
	const failed = (what: string) => (error: unknown) =>
		log?.(what, { code: (error as Error).name });
	let applied = true;
	const apply = () =>
		applyDecisions({
			db,
			raw,
			decisions: decisions.read().decisions,
			projects,
			devices,
		});
	const removal = createRemoval({ db, raw, decisions, clock });
	const keep = createKeep({ db, clock, removal, log });
	const exporter = createExport({
		db,
		raw,
		places,
		clock,
		keepMonths: keep.months,
	});
	const views = createViews({
		db,
		raw,
		places,
		keep,
		exporter,
		dirs,
	});
	const { jobs } = deps;
	jobs?.register(createMoveJob(raw) as Parameters<JobService["register"]>[0]);
	const moves = () => jobs?.list({ active: true, kind: "memory.move" }) ?? [];
	const startMove: Memory["startMove"] = async (to) => {
		if (!jobs) throw new NeoError("UNAVAILABLE", "Moving is not available");
		// says at once that no NAS is set up
		places.target(to);
		if (moves().length > 0 || raw.moveProgress())
			throw new NeoError("CONFLICT", "The conversations are being moved");
		const { at, moving } = places.state();
		if (at.location === to && !moving)
			throw new NeoError("CONFLICT", "The conversations are there already");
		return (await jobs.start("memory.move", { to })).id;
	};
	const applyAll = () =>
		apply().then((gone) => {
			if (!gone) removal.filesLeft();
		});
	// What was decided holds before this line returns, so before any request is answered.
	let deleted: Promise<void> = Promise.resolve();
	try {
		deleted = applyAll().catch(
			failed("memory: not all files could be deleted"),
		);
		devices.sync();
	} catch (error) {
		applied = false;
		failed("memory: the list of decisions could not be applied")(error);
	}
	removal.after(deleted);
	deps.nas?.registerUser?.(async (share) => places.usersOf(share));
	const open = () =>
		applied && (!devices.known() || decisions.state() === "ok");
	const receiving: Memory["receiving"] = {
		open,
		async state() {
			if (!open())
				return {
					open: false,
					reason:
						decisions.state() === "missing" ? "list-missing" : "list-damaged",
				};
			const place = places.state().at;
			try {
				if (await places.low(place, await places.root(place)))
					return { open: false, reason: "disk-full" };
			} catch {
				return {
					open: false,
					reason: place.location === "nas" ? "nas-away" : "disk-full",
				};
			}
			return { open: true, reason: null };
		},
		confirm() {
			if (!applied) {
				void applyAll().catch(failed("memory: not all files could be deleted"));
				applied = true;
			}
			decisions.begin(clock());
		},
	};
	return {
		devices,
		machines: createMemoryMachines({
			db,
			clock,
			devices,
			hostname: deps.hostname ?? osHostname,
		}),
		projects,
		raw,
		places,
		dirs,
		decisions,
		removal,
		keep,
		views,
		export: exporter,
		startMove,
		async stopMove() {
			// it may have ended meanwhile
			for (const job of moves()) await jobs?.cancel(job.id).catch(() => {});
			await raw.stopMove();
		},
		receiving,
		invite(origin) {
			const { code, expiresAt } = devices.invite();
			return {
				command: `curl -fsS ${origin}/memory/connect/${code} | sh`,
				expiresAt,
			};
		},
		onStored(listener) {
			listeners.add(listener);
			return () => void listeners.delete(listener);
		},
		start() {
			void deleted
				.then(async () => {
					keep.start();
					const { moving } = places.state();
					// a move that was cut off goes on where it can be seen and stopped
					if (moving && jobs) await startMove(moving.location);
					else await raw.resume();
				})
				.catch(failed("memory: a move could not go on"));
		},
		stop: () => keep.stop(),
		route: {
			db,
			clock,
			tokens,
			devices,
			projects,
			raw,
			open,
			limits: deps.limits,
			log,
			stored(session) {
				for (const listener of listeners)
					try {
						listener(session);
					} catch (error) {
						failed("memory: a listener failed")(error);
					}
			},
		},
	};
}

/** The device routes and what a computer fetches, on the panel's app, and the start. */
export function registerMemory(
	app: FastifyInstance,
	memory: Memory,
	http: Pick<MemoryRouteDeps, "originAllowed" | "peerAddress" | "clientIp"> &
		/** The panel's private address; without one, computers are offered nothing to fetch. */
		Partial<Pick<MemoryPluginDeps, "origin">>,
): void {
	const { origin = () => undefined, ...device } = http;
	registerMemoryRoute(app, { ...memory.route, ...device });
	registerMemoryPluginRoute(app, {
		devices: memory.devices,
		origin,
		originAllowed: http.originAllowed,
		peerAddress: http.peerAddress,
	});
	app.addHook("onReady", async () => memory.start());
	app.addHook("onClose", async () => memory.stop());
}

/** `createMemory` when the feature is on and there is a folder for it; nothing otherwise. */
export function wireMemory(
	enabled: boolean,
	dir: string | undefined,
	deps: Omit<MemoryDeps, "dir">,
): Memory | undefined {
	return enabled && dir ? createMemory({ ...deps, dir }) : undefined;
}
