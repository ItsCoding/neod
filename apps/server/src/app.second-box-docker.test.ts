import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import {
	createHost,
	createMockDocker,
	createMockNetflows,
	type HostDrivers,
	type MockDocker,
} from "@neo/host";
import { type BoxId, FeatureId, FlowQueryInput } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { knownDevice, sessionCookieOf } from "../test/signin.js";
import { createActivity } from "./activity/wiring.js";
import { createApp } from "./app.js";
import { createAuth } from "./auth/sessions.js";
import { issueSetupToken } from "./auth/setup-token.js";
import { runMigrations } from "./db/migrate.js";
import { openDb } from "./db/open.js";
import { createDisk } from "./disk/wiring.js";
import { createNetflows } from "./netflows/wiring.js";
import { appRouter } from "./routers/index.js";

// Only what shows or operates containers, images, volumes and networks sees the Docker of another box (`host.dockers`). Everything
// else is about this server and keeps `host.docker`: these tests attach a second box whose driver records every call, run the
// parts of the panel over it, and find that none of them asked it anything (the terminal's targets aside).

const BOX = "box-00000b02" as BoxId;
const ORIGIN = "https://neo.test";
const PASSWORD = "correct horse battery";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

/** A second box on `host`; `asked` lists every call made to its Docker. */
function attachBox(host: HostDrivers): { asked: string[]; far: MockDocker } {
	const far = createMockDocker({ seed: "box-2" });
	const asked: string[] = [];
	const recorded = new Proxy(far, {
		get(target, key) {
			const value = Reflect.get(target, key);
			if (typeof value !== "function") return value;
			return (...args: unknown[]) => {
				asked.push(String(key));
				return value.apply(target, args);
			};
		},
	});
	host.dockers.attach(BOX, recorded, {
		name: "box-2",
		onChange: () => () => {},
	});
	return { asked, far };
}

function database() {
	const db = openDb(":memory:");
	runMigrations(db);
	cleanup.push(() => db.$client.close());
	return db;
}

function folder(): string {
	const dir = mkdtempSync(join(tmpdir(), "neo-second-box-"));
	cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

const until = async (condition: () => boolean): Promise<void> => {
	for (let i = 0; i < 500 && !condition(); i++)
		await new Promise((resolve) => setTimeout(resolve, 20));
	expect(condition()).toBe(true);
};

describe("a second box's Docker does not leak into this server's facts", () => {
	test("disk owners", async () => {
		const host = createHost({ NEO_HOST: "mock" });
		const { asked } = attachBox(host);
		const disk = createDisk({
			db: database(),
			host,
			jobs: {
				register: () => {},
				start: async () => ({ id: "abcdefghijkl" }) as never,
				list: () => [],
				activeParams: () => [],
				activeOn: () => [],
				cancel: async () => {},
			},
			storage: { list: async () => [] },
			clock: () => 1_000,
			roots: {
				stacks: "/srv/stacks",
				dockerRoot: "/var/lib/docker",
				dataDir: "/var/lib/neo",
				backupCache: "/var/lib/neo/restic-cache",
				notesDir: "/var/lib/neo/notes",
			},
			features: { docker: true, machines: true },
			log: () => {},
			onError: () => {},
		});
		const owners = await disk.parts.owners.of("local", [
			"/var/lib/docker/volumes/uptime_data/_data",
			"/var/lib/docker/overlay2",
		]);
		expect(JSON.stringify(Object.values(owners))).not.toContain('"uptime');
		expect(asked).toEqual([]);
	});

	test("network flows", async () => {
		const host = {
			...createHost({ NEO_HOST: "mock" }),
			netflows: createMockNetflows({ tickMs: 20 }),
		};
		const { asked } = attachBox(host);
		const netflows = createNetflows({
			db: database(),
			host,
			docker: true,
			machines: true,
			tunnelPort: 8444,
			geoipDir: folder(),
			childTuning: { windowMs: 100 },
			onError: () => {},
		});
		cleanup.push(() => netflows.stop());
		await netflows.service.enable();
		await until(
			() =>
				netflows.service.query(FlowQueryInput.parse({ range: "1h" })).rows
					.length > 0,
		);
		expect(asked).toEqual([]);
	}, 20_000);

	test("activity", async () => {
		const host = createHost({ NEO_HOST: "mock" });
		const { asked } = attachBox(host);
		const pending: Array<() => void> = [];
		let now = 1_800_000_000_000;
		const activity = createActivity({
			db: database(),
			host,
			metrics: { snapshot: () => ({ kind: "snapshot", latest: null }) },
			docker: true,
			machines: true,
			version: "1",
			clock: () => now,
			timers: {
				setTimeout: (callback) => pending.push(callback),
				clearTimeout: () => {},
			},
			onError: () => {},
		});
		activity.start();
		cleanup.push(() => activity.stop());
		for (let i = 0; i < 15; i++) {
			now += 5_000;
			pending.shift()?.();
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
		expect(asked).toEqual([]);
	});

	test("the whole panel (sleep, vulnerabilities, backups, updates and the rest): no page without a box asks it", async () => {
		const dir = folder();
		const db = openDb(":memory:");
		runMigrations(db);
		const host = createHost({ NEO_HOST: "mock" });
		const { asked } = attachBox(host);
		const auth = createAuth(db, { now: () => Date.now() });
		const app = await createApp({
			db,
			auth,
			host,
			clock: () => Date.now(),
			dataKey: Buffer.alloc(32, 1),
			boxes: { tmpDir: join(dir, "tmp"), release: "1.0.0" },
			config: {
				origins: [ORIGIN],
				features: [...FeatureId.options],
				version: "1",
				cookieSecure: "false",
			},
		});
		cleanup.push(async () => {
			await app.close();
			db.$client.close();
		});
		await auth.setupWithToken(issueSetupToken(db, Date.now()), PASSWORD);
		const login = await app.inject({
			method: "POST",
			url: "/trpc/auth.login",
			headers: {
				origin: ORIGIN,
				"content-type": "application/json",
				cookie: knownDevice(auth),
			},
			payload: JSON.stringify({ password: PASSWORD }),
		});
		const cookie = sessionCookieOf(login.headers["set-cookie"]) as string;
		await app.ready();
		// The terminal's registry lists the containers of the boxes too: once as the panel starts (forgotten here) and then every 30 s
		// for as long as it runs. A loop below that took that long would name the query it happened to be at.
		asked.splice(0);

		// every query that takes no input
		const queries = Object.entries(
			appRouter._def.procedures as unknown as Record<
				string,
				{ _def: { type: string } }
			>,
		)
			.filter(([, procedure]) => procedure._def.type === "query")
			.map(([path]) => path);
		let answered = 0;
		const askedBy: string[] = [];
		for (const path of queries) {
			const response = await app.inject({
				method: "GET",
				url: `/trpc/${path}`,
				headers: { cookie },
			});
			if (response.statusCode === 200) answered += 1;
			if (asked.splice(0).length > 0) askedBy.push(path);
		}
		expect(answered).toBeGreaterThan(40);
		// a shell can be opened in a container of a box, so the terminal's targets do
		expect(askedBy).toEqual(["terminal.targets.list"]);

		// the recorder does record: a list that asks for the other boxes reaches it
		await app.inject({
			method: "GET",
			url: `/trpc/docker.containers.list?input=${encodeURIComponent(JSON.stringify({ all: true, boxes: true }))}`,
			headers: { cookie },
		});
		expect(asked).toContain("containers");
	}, 60_000);

	test("only the places that show or operate Docker things use the merged driver", () => {
		const src = fileURLToPath(new URL(".", import.meta.url));
		const users = readdirSync(src, { recursive: true, encoding: "utf8" })
			.filter((f) => f.endsWith(".ts") && !/\.test\.ts$|test-support/.test(f))
			.filter((f) =>
				/\bdockers\b|BoxedDocker/.test(readFileSync(join(src, f), "utf8")),
			)
			.map((f) => relative(".", f))
			.sort();
		// netflows, sleep, statelock, vulns, activity, backups, publishing, autoupdate, media and catalog are not here
		expect(users).toEqual([
			// attaches each box
			"app.ts",
			"apps/service.ts",
			"boxes/wire.ts",
			// who uses a folder of a box is asked from that box's Docker, and from no other box's
			"disk/wiring.ts",
			// the counting of disk use names a box's containers with that box's Docker, and no other box's
			"diskuse/wiring.ts",
			"docker/box-of.ts",
			"docker/containers.ts",
			"docker/images.ts",
			"docker/networks.ts",
			"docker/services.ts",
			// the update check asks a box only about the containers of neod's apps there, and the images they run
			"docker/update-check.ts",
			"docker/volumes.ts",
			// how many containers a restart of a computer stops is counted with that computer's Docker, and no other's
			"hostops/wire.ts",
			"jobs/boxes.ts",
			"jobs/kinds/image-pull.ts",
			// a start or stop of an app of a box goes to that box: the job refuses when the row names another computer
			"jobs/kinds/stack-action.ts",
			// the same for its removal
			"jobs/kinds/stack-delete.ts",
			// a stack on a box is planned, checked and shown with that box's Docker, and no other stack is
			"jobs/kinds/stack-deploy.ts",
			// asks only whether there are boxes: which app the target of a quick start belongs to
			"routers/terminal.ts",
			"stacks/boxes.ts",
			"trpc.ts",
		]);
		// what app.ts hands the merged driver to: the Docker lists, `container_exec`, and the check that says a container this
		// server does not know may be on a box (the terminal's access level)
		const uses = readFileSync(join(src, "app.ts"), "utf8")
			.split("\n")
			.filter((line) => line.includes("dockers"))
			.map((line) => line.trim());
		expect(uses).toEqual([
			// the stacks that are on a box
			"docker: deps.host.dockers,",
			"boxes: deps.host.dockers,",
			"dockers: deps.host.dockers,",
			// who uses a folder: the answer names the computer of each container
			"list: () => deps.host.dockers.containers({ all: true }),",
			"() => deps.host.dockers.boxes().length > 0,",
		]);
	});
});
