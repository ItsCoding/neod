import { hostname as osHostname } from "node:os";
import type { MemoryInvite } from "@neo/shared";
import type { FastifyInstance } from "fastify";
import type { TokenService } from "../api-tokens/service.js";
import type { Db } from "../db/open.js";
import type { SecretStore } from "../secrets/store.js";
import type { StorageService } from "../storage/service.js";
import { applyDeletions } from "./deletions.js";
import { createDevices, type Devices } from "./devices.js";
import { createProjectKeys } from "./keys.js";
import {
	createLocations,
	type MemoryLocations,
	type MemoryNas,
	memoryDirs,
} from "./location.js";
import { createProjects, type Projects } from "./projects.js";
import {
	createRawStore,
	type RawSession,
	type RawStore,
	type RawStoreDeps,
} from "./raw-store.js";
import {
	type MemoryLimits,
	type MemoryRouteDeps,
	registerMemoryRoute,
} from "./route.js";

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
	hostname?: () => string;
	log?: (message: string, detail?: Record<string, unknown>) => void;
	limits?: Partial<MemoryLimits>;
	/** For tests: see `RawStoreDeps.write`. */
	write?: RawStoreDeps["write"];
}

export interface Memory {
	devices: Devices;
	projects: Projects;
	raw: RawStore;
	places: MemoryLocations;
	/** The raw folder on neod's disk and the ones beside it (deletions, index, model). */
	dirs: ReturnType<typeof memoryDirs>;
	/** A one-time code for "Add a computer", as the command to run there. */
	invite(origin: string): MemoryInvite;
	/** Called after rows of a session were stored; returns the way to stop. */
	onStored(listener: (session: RawSession) => void): () => void;
	/** Goes on with a move that was cut off. Call once the server runs. */
	start(): void;
	route: Omit<MemoryRouteDeps, "originAllowed" | "peerAddress" | "clientIp">;
}

export function createMemory(deps: MemoryDeps): Memory {
	const { db, tokens, clock, log } = deps;
	const places = createLocations({
		db,
		clock,
		dir: deps.dir,
		nas: deps.nas,
		hostname: deps.hostname ?? osHostname,
	});
	const raw = createRawStore({
		db,
		keys: createProjectKeys(deps.secrets),
		places,
		write: deps.write,
		log,
	});
	const devices = createDevices({ db, tokens, clock });
	const projects = createProjects({ db, clock });
	const listeners = new Set<(session: RawSession) => void>();
	const failed = (what: string) => (error: unknown) =>
		log?.(what, { code: (error as Error).name });
	const dirs = memoryDirs(deps.dir);
	// The rows of what was deleted are gone before this line returns, so before any request is answered.
	const deleted = applyDeletions({
		db,
		raw,
		dir: dirs.deletions,
	}).catch(failed("memory: the deletions could not all be repeated"));
	deps.nas?.registerUser?.(async (share) => places.usersOf(share));
	return {
		devices,
		projects,
		raw,
		places,
		dirs,
		invite(origin) {
			const { code, expiresAt } = devices.invite();
			return {
				command: `curl -fsSL ${origin}/memory/connect/${code} | sh`,
				expiresAt,
			};
		},
		onStored(listener) {
			listeners.add(listener);
			return () => void listeners.delete(listener);
		},
		start() {
			void deleted
				.then(() => raw.resume())
				.catch(failed("memory: a move could not go on"));
		},
		route: {
			db,
			clock,
			tokens,
			devices,
			projects,
			raw,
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

/** The device routes on the panel's app, and the start. */
export function registerMemory(
	app: FastifyInstance,
	memory: Memory,
	http: Pick<MemoryRouteDeps, "originAllowed" | "peerAddress" | "clientIp">,
): void {
	registerMemoryRoute(app, { ...memory.route, ...http });
	app.addHook("onReady", async () => memory.start());
}

/** `createMemory` when the feature is on and there is a folder for it; nothing otherwise. */
export function wireMemory(
	enabled: boolean,
	dir: string | undefined,
	deps: Omit<MemoryDeps, "dir">,
): Memory | undefined {
	return enabled && dir ? createMemory({ ...deps, dir }) : undefined;
}
