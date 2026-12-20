import type { ContainerRecord } from "@neo/host";
import { NeoError, type StackDumpConfig } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { ENV_KEYS_SCRIPT, shArgv } from "./scripts.js";
import { type DumpSettings, type DumpStore, DumpsService } from "./service.js";
import type { DumpTransport } from "./transport.js";

const container = (
	service: string,
	image: string,
	extra: Partial<ContainerRecord> = {},
): ContainerRecord =>
	({
		id: `${service.padEnd(12, "0").slice(0, 12)}`.replace(/[^0-9a-f]/g, "a"),
		name: `web-${service}-1`,
		project: "web",
		service,
		image,
		state: "running",
		ports: [],
		labels: {},
		...extra,
	}) as ContainerRecord;

function memoryStore(initial: Partial<DumpSettings> = {}): DumpStore & {
	value: DumpSettings;
} {
	const store = {
		value: { dumps: [], last: {}, ...initial } as DumpSettings,
		read: () => store.value,
		writeDumps(_stackId: string, dumps: DumpSettings["dumps"]) {
			store.value = { ...store.value, dumps };
		},
	};
	return store;
}

function service(
	containers: ContainerRecord[],
	opts: {
		composeImages?: Record<string, string | null>;
		envKeys?: Record<string, string[]>;
		store?: ReturnType<typeof memoryStore>;
	} = {},
) {
	const probed: string[] = [];
	const transport: DumpTransport = {
		async exec(id, argv, options) {
			expect(argv).toEqual(shArgv(ENV_KEYS_SCRIPT));
			probed.push(id);
			const keys = opts.envKeys?.[id] ?? [];
			options.stdout?.write(keys.map((k) => `${k}\n`).join(""));
			return { code: 0, stderr: "" };
		},
	};
	const store = opts.store ?? memoryStore();
	const dumps = new DumpsService({
		containers: async () => containers,
		transport,
		services: async () =>
			Object.entries(opts.composeImages ?? {}).map(([name, image]) => ({
				name,
				image,
			})),
		store,
		clock: () => 1_000,
	});
	return { dumps, probed, store };
}

const ROW = { id: "stack-1", name: "web" };

describe("detect", () => {
	test("finds the databases of a stack by image and runs no probe for them", async () => {
		const { dumps, probed } = service([
			container("db", "postgres:16"),
			container("cache", "redis:7"),
			container("app", "nextcloud:30"),
		]);
		expect(await dumps.detect("web")).toEqual([
			{ service: "db", container: expect.any(String), engine: "postgres" },
		]);
		// the other two had no clue in their names: their environment names were asked for
		expect(probed).toHaveLength(2);
	});

	test("a service by an unknown image is found by the names of its environment variables", async () => {
		const store = container("store", "registry.example/custom:1", {
			ports: ["3306/tcp"],
		});
		const { dumps } = service([store], {
			envKeys: { [store.id]: ["MARIADB_ROOT_PASSWORD", "PATH"] },
		});
		expect(await dumps.detect("web")).toMatchObject([
			{ service: "store", engine: "mariadb" },
		]);
	});

	test("a database that is not running is still found, by the image of the compose file", async () => {
		const { dumps } = service([], { composeImages: { db: "mysql:8.4" } });
		expect(await dumps.detect("web")).toEqual([
			{ service: "db", container: null, engine: "mysql" },
		]);
	});

	test("asks the environment of at most a dozen unknown containers", async () => {
		const many = Array.from({ length: 20 }, (_, i) =>
			container(`s${i.toString(16).padStart(2, "a")}`, "app:1"),
		);
		const { dumps, probed } = service(many);
		await dumps.detect("web");
		expect(probed.length).toBeLessThanOrEqual(12);
	});
});

describe("view and set", () => {
	test("lists the detected databases, off until the owner switches them on", async () => {
		const { dumps } = service([container("db", "postgres:16")]);
		expect(await dumps.view(ROW)).toEqual([
			{
				service: "db",
				engine: "postgres",
				enabled: false,
				running: true,
				lastAt: null,
				lastBytes: null,
				lastError: null,
			},
		]);
	});

	test("shows what the last dumps did", async () => {
		const store = memoryStore({
			dumps: [{ service: "db", engine: "postgres", enabled: true }],
			last: { db: { at: 5, bytes: 1234, error: null } },
		});
		const { dumps } = service([container("db", "postgres:16")], { store });
		expect(await dumps.view(ROW)).toMatchObject([
			{
				service: "db",
				enabled: true,
				lastAt: 5,
				lastBytes: 1234,
				lastError: null,
			},
		]);
	});

	test("a switched-on service that is gone stays listed, so it can be switched off", async () => {
		const store = memoryStore({
			dumps: [{ service: "old", engine: "mysql", enabled: true }],
		});
		const { dumps } = service([], { store });
		expect(await dumps.view(ROW)).toMatchObject([
			{ service: "old", engine: "mysql", enabled: true, running: false },
		]);
	});

	test("saves only service, engine and switch; the engine is the detected one", async () => {
		const { dumps, store } = service([container("db", "postgres:16")]);
		await dumps.set(ROW, [
			{
				service: "db",
				engine: "mysql",
				enabled: true,
				lastError: "forged",
			} as StackDumpConfig,
		]);
		expect(store.value.dumps).toEqual([
			{ service: "db", engine: "postgres", enabled: true },
		]);
		expect(dumps.enabled("stack-1")).toEqual([
			{ service: "db", engine: "postgres" },
		]);
	});

	test("refuses to switch on a service that is not a database of the stack", async () => {
		const { dumps } = service([container("cache", "redis:7")]);
		await expect(
			dumps.set(ROW, [{ service: "cache", engine: "postgres", enabled: true }]),
		).rejects.toThrow(NeoError);
		await expect(
			dumps.set(ROW, [{ service: "nope", engine: "postgres", enabled: true }]),
		).rejects.toThrow("not a database");
	});

	test("a switch that is off may name a service that is gone", async () => {
		const { dumps, store } = service([]);
		await dumps.set(ROW, [{ service: "old", engine: "mysql", enabled: false }]);
		expect(store.value.dumps).toEqual([
			{ service: "old", engine: "mysql", enabled: false },
		]);
	});
});

describe("pointInfo", () => {
	test("reads the dumps and the stop from the tags of a snapshot", () => {
		expect(
			DumpsService.pointInfo([
				"neo",
				"stack:web",
				"dump:db",
				"dump:mail_db.1",
				"stopped",
			]),
		).toEqual({ dumps: ["db", "mail_db.1"], filesStopped: true });
		expect(DumpsService.pointInfo(["neo", "stack:web"])).toEqual({
			dumps: [],
			filesStopped: false,
		});
	});
});
