import type { ContainerRecord } from "@neo/host";
import {
	type DumpEngine,
	NeoError,
	ServiceName,
	type StackDumpConfig,
} from "@neo/shared";
import {
	type DetectedDatabase,
	type DetectService,
	detectDatabases,
	engineOfImage,
	probeEnvKeys,
} from "./detect.js";
import { DUMP_TAG_PREFIX, STOPPED_TAG } from "./scripts.js";
import type { DumpTransport } from "./transport.js";

// What the Backups app knows about the databases of a stack (B5): which services are databases, which dumps the owner switched
// on and what the last dumps did. The settings live in the stack's backup row (`backup_stack.config`), see `DumpStore`.

export interface StoredDump {
	service: string;
	engine: DumpEngine;
	enabled: boolean;
}

/** The outcome of the last dump of a service: when it was taken and how big it was, or why it failed. */
export interface DumpLast {
	at: number | null;
	bytes: number | null;
	error: string | null;
}

export interface DumpSettings {
	dumps: StoredDump[];
	last: Record<string, DumpLast>;
}

export interface DumpStore {
	read(stackId: string): DumpSettings;
	writeDumps(stackId: string, dumps: StoredDump[]): void;
}

export interface DumpsDeps {
	/** The containers of this host (`DockerDriver.containers`). */
	containers(filter: {
		project?: string;
		all?: boolean;
	}): Promise<ContainerRecord[]>;
	/** How a script is run next to a database: only the names of the environment variables are asked for here. */
	transport: DumpTransport;
	/** The services of a stack's compose file with their images (known while the stack is stopped, too). */
	services(stack: string): Promise<{ name: string; image: string | null }[]>;
	store: DumpStore;
	clock: () => number;
}

/** At most this many containers are asked for their environment names in one detection. */
const MAX_PROBES = 12;
const PROBE_MS = 8000;
/** The names of a container's variables do not change while it lives. */
const ENV_CACHE_MS = 5 * 60_000;

export class DumpsService {
	private readonly envCache = new Map<string, { at: number; keys: string[] }>();

	constructor(private readonly d: DumpsDeps) {}

	/** The databases among a stack's services now. */
	async detect(stack: string): Promise<DetectedDatabase[]> {
		const all = await this.d
			.containers({ project: stack, all: true })
			.catch(() => []);
		const compose = await this.d.services(stack).catch(() => []);
		const byService = new Map<string, ContainerRecord>();
		for (const c of all) {
			if (!c.service) continue;
			const known = byService.get(c.service);
			// a running container is the one that counts
			if (!known || (known.state !== "running" && c.state === "running"))
				byService.set(c.service, c);
		}
		const names = [
			...new Set([...compose.map((s) => s.name), ...byService.keys()]),
		];
		const composeImage = new Map(compose.map((s) => [s.name, s.image]));
		const services: DetectService[] = names.map((name) => {
			const c = byService.get(name);
			const running = c?.state === "running" ? c : undefined;
			return {
				service: name,
				container: running?.id ?? null,
				image: c?.image ?? composeImage.get(name) ?? null,
				ports: running?.ports ?? [],
			};
		});
		// an image with no database name may still be one: only the names of its variables are asked for, from running containers
		const unknown = services
			.filter((s) => s.container && engineOfImage(s.image) === null)
			.slice(0, MAX_PROBES);
		await Promise.all(
			unknown.map(async (s) => {
				s.envKeys = await this.envKeys(s.container as string);
			}),
		);
		return detectDatabases(services);
	}

	private async envKeys(container: string): Promise<string[]> {
		const now = this.d.clock();
		const cached = this.envCache.get(container);
		if (cached && now - cached.at < ENV_CACHE_MS) return cached.keys;
		const keys = await probeEnvKeys(
			this.d.transport,
			container,
			AbortSignal.timeout(PROBE_MS),
		);
		this.envCache.set(container, { at: now, keys });
		for (const key of [...this.envCache.keys()].slice(0, -200))
			this.envCache.delete(key);
		return keys;
	}

	/** What the item's page shows: each detected database (and each switched-on one that is gone) with its switch and last dump. */
	async view(row: { id: string; name: string }): Promise<StackDumpConfig[]> {
		const settings = this.d.store.read(row.id);
		const detected = await this.detect(row.name);
		const out: StackDumpConfig[] = [];
		const entry = (
			service: string,
			engine: DumpEngine,
			running: boolean,
		): StackDumpConfig => {
			const last = settings.last[service];
			return {
				service,
				engine,
				enabled:
					settings.dumps.find((s) => s.service === service)?.enabled ?? false,
				running,
				lastAt: last?.at ?? null,
				lastBytes: last?.bytes ?? null,
				lastError: last?.error ?? null,
			};
		};
		for (const db of detected)
			out.push(entry(db.service, db.engine, db.container !== null));
		for (const stored of settings.dumps)
			if (!detected.some((db) => db.service === stored.service))
				out.push(entry(stored.service, stored.engine, false));
		return out;
	}

	/**
	 * Saves the switches. Only `service`, `engine` and `enabled` are taken from the request, and the engine is the detected one: a
	 * service can only be switched on when it is a database of this stack now.
	 */
	async set(
		row: { id: string; name: string },
		dumps: readonly StackDumpConfig[],
	): Promise<void> {
		const detected = await this.detect(row.name);
		const out: StoredDump[] = [];
		for (const dump of dumps) {
			if (!ServiceName.safeParse(dump.service).success)
				throw new NeoError("INVALID", "That is not a service name");
			if (out.some((s) => s.service === dump.service))
				throw new NeoError("INVALID", `${dump.service} is listed twice`);
			const found = detected.find((db) => db.service === dump.service);
			if (!found && dump.enabled)
				throw new NeoError(
					"INVALID",
					`${dump.service} is not a database neod can dump (Postgres, MySQL and MariaDB services of ${row.name})`,
				);
			out.push({
				service: dump.service,
				engine: found?.engine ?? dump.engine,
				enabled: dump.enabled,
			});
		}
		this.d.store.writeDumps(row.id, out);
	}

	/** The dumps a backup of the stack takes now. */
	enabled(stackId: string): { service: string; engine: DumpEngine }[] {
		return this.d.store
			.read(stackId)
			.dumps.filter((s) => s.enabled)
			.map(({ service, engine }) => ({ service, engine }));
	}

	/** What the tags of a snapshot say: the services whose dump it holds and whether the stack was stopped for its files. */
	static pointInfo(tags: readonly string[]): {
		dumps: string[];
		filesStopped: boolean;
	} {
		return {
			dumps: tags
				.filter((t) => t.startsWith(DUMP_TAG_PREFIX))
				.map((t) => t.slice(DUMP_TAG_PREFIX.length))
				.filter((s) => ServiceName.safeParse(s).success),
			filesStopped: tags.includes(STOPPED_TAG),
		};
	}
}
