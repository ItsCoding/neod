import { CONVERTER_VERSION } from "@neo/catalog";
import { NeoError } from "@neo/shared";
import { afterEach, describe, expect, test, vi } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { stack } from "../db/schema.js";
import type { Checkout } from "./fetch.js";
import { assertFolders, CatalogService } from "./service.js";

const DAY = 24 * 3600_000;
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0)) await fn();
});

const template = (port = 80) =>
	`# slogan: An app\n# port: ${port}\nservices:\n  web:\n    image: a\n`;

function checkout(names: string[], commit = "c".repeat(40)): Checkout {
	return {
		commit,
		templates: names.map((n) => ({ file: `${n}.yaml`, text: template() })),
		icon: async () => null,
	};
}

function setup(first: string[] = ["alpha", "beta", "gamma", "delta"]) {
	const db = openDb(":memory:");
	runMigrations(db);
	let now = 1_000_000_000_000;
	let next: () => Promise<Checkout> = async () => checkout(first);
	const fetch = vi.fn(() => next());
	const errors: unknown[] = [];
	const service = new CatalogService({
		db,
		clock: () => now,
		fetch,
		icon: async () => null,
		onError: (e) => errors.push(e),
		featured: ["coolify.alpha", "coolify.missing"],
		starters: ["coolify.beta"],
	});
	cleanup.push(async () => {
		await service.stop();
		db.$client.close();
	});
	return {
		db,
		service,
		fetch,
		errors,
		get now() {
			return now;
		},
		advance: (ms: number) => {
			now += ms;
		},
		serve: (names: string[]) => {
			next = async () => checkout(names);
		},
		fail: (message = "no network") => {
			next = async () => {
				throw new NeoError("UNAVAILABLE", message);
			};
		},
		set: (fn: () => Promise<Checkout>) => {
			next = fn;
		},
	};
}

const keys = (s: CatalogService) =>
	s
		.list()
		.apps.map((a) => a.key)
		.sort();

describe("the folders chosen for an app", () => {
	test("neither a whole data disk nor what neod keeps on one, each with its sentence", () => {
		const locations = [
			{ id: "all", label: "All", path: "/srv", freeBytes: null },
		];
		const choose = (path: string) => () =>
			assertFolders([{ id: "data", path }], locations);
		expect(choose("/srv/disks/disk1/photos")).not.toThrow();
		expect(choose("/srv/disks/disk1")).toThrow(/not the whole disk/);
		expect(choose("/srv/disks/disk1/neod/drop")).toThrow(/keeps its own/);
		expect(choose("/data/x")).toThrow(/one of the places neod lists/);
	});
});

describe("CatalogService.refresh", () => {
	test("lets other work run between two templates", async () => {
		const t = setup(["alpha", "beta", "gamma", "delta"]);
		let turns = 0;
		let done = false;
		const tick = () => {
			turns++;
			if (!done) setImmediate(tick);
		};
		setImmediate(tick);
		await t.service.refresh();
		done = true;
		expect(turns).toBeGreaterThanOrEqual(4);
	});

	test("a template with a very large map is parsed once, in linear time", {
		timeout: 60_000,
	}, async () => {
		const keys = Array.from({ length: 16_000 }, (_, i) => `      K${i}: v`);
		const t = setup(["alpha"]);
		t.set(async () => ({
			...checkout([]),
			templates: [
				{
					file: "big.yaml",
					text: `${template()}    environment:\n${keys.join("\n")}\n`,
				},
			],
		}));
		const start = performance.now();
		await t.service.refresh();
		expect(performance.now() - start).toBeLessThan(3500);
		expect(t.service.get("coolify.big").level).toBe("basic");
	});

	test("an app that mounts a path neod refuses is manual, and says which", async () => {
		const t = setup();
		const mounting = (name: string, mount: string) => ({
			file: `${name}.yaml`,
			text: `${template()}    volumes:\n      - ${mount}\n`,
		});
		t.set(async () => ({
			...checkout([]),
			templates: [
				mounting("logs", "/var/lib/docker/containers:/logs:ro"),
				mounting("random", "/dev/urandom:/dev/random:ro"),
				mounting("root", "/:/host"),
				mounting("socket", "/var/run/docker.sock:/var/run/docker.sock"),
				mounting("clock", "/etc/localtime:/etc/localtime:ro"),
			],
		}));
		await t.service.refresh();
		const level = (id: string) => t.service.get(`coolify.${id}`).level;
		expect(["logs", "random", "root", "socket", "clock"].map(level)).toEqual([
			"manual",
			"manual",
			"manual",
			"basic",
			"basic",
		]);
		expect(t.service.get("coolify.logs").manualReason).toBe(
			"web mounts /var/lib/docker/containers, which neod does not allow",
		);
		expect(() => t.service.installable("coolify.logs")).toThrow(/by hand/);
	});

	test("converts every template; the first refresh marks nothing as new", async () => {
		const t = setup(["alpha", "beta"]);
		expect(t.service.list()).toMatchObject({
			apps: [],
			updatedAt: null,
			stale: null,
		});
		const result = await t.service.refresh();
		expect(result).toEqual({
			updatedAt: t.now,
			stale: null,
			apps: 2,
			failed: [],
		});
		expect(t.service.list().apps).toEqual([
			{
				key: "coolify.alpha",
				source: "coolify",
				name: "Alpha",
				summary: "An app",
				category: "other",
				tags: [],
				icon: null,
				level: "basic",
				extraPermissions: false,
				unmaintained: false,
				firstSeen: 0,
				isNew: false,
				installed: false,
			},
			expect.objectContaining({ key: "coolify.beta", isNew: false }),
		]);
		expect(t.service.list().featured).toEqual([
			"coolify.alpha",
			"coolify.missing",
		]);
	});

	test("lists what did not convert, one that upstream ignores included", async () => {
		const t = setup();
		t.set(async () => ({
			...checkout(["alpha"]),
			templates: [
				{ file: "alpha.yaml", text: template() },
				{ file: "bad.yaml", text: "services: [" },
				{ file: "old.yaml", text: "# ignore: true\nservices: {}\n" },
				{ file: "alpha.yml", text: template(81) },
			],
		}));
		await t.service.refresh();
		expect(t.service.list().failed.map((f) => f.file)).toEqual([
			"bad.yaml",
			"old.yaml",
			"alpha.yml",
		]);
		expect(t.service.get("coolify.alpha").web?.port).toBe(80);
	});

	test("first seen survives, a new app is new for 14 days", async () => {
		const t = setup(["alpha", "beta"]);
		await t.service.refresh();
		t.advance(DAY);
		const added = t.now;
		t.serve(["alpha", "beta", "gamma"]);
		await t.service.refresh();
		t.advance(13 * DAY);
		await t.service.refresh();
		const gamma = () =>
			t.service.list().apps.find((a) => a.key === "coolify.gamma");
		expect(gamma()).toMatchObject({ firstSeen: added, isNew: true });
		t.advance(2 * DAY);
		expect(gamma()).toMatchObject({ firstSeen: added, isNew: false });
		expect(
			t.service.list().apps.find((a) => a.key === "coolify.alpha")?.isNew,
		).toBe(false);
	});

	test("a vanished app is marked, not deleted, and comes back as it was", async () => {
		const t = setup();
		await t.service.refresh();
		t.serve(["alpha", "beta", "gamma"]);
		await t.service.refresh();
		expect(keys(t.service)).toEqual([
			"coolify.alpha",
			"coolify.beta",
			"coolify.gamma",
		]);
		expect(t.service.get("coolify.delta").name).toBe("Delta");
		expect(t.service.available("coolify.delta")).toBe(false);
		t.advance(30 * DAY);
		t.serve(["alpha", "beta", "gamma", "delta"]);
		await t.service.refresh();
		expect(t.service.available("coolify.delta")).toBe(true);
		expect(
			t.service.list().apps.find((a) => a.key === "coolify.delta")?.isNew,
		).toBe(false);
	});

	test("a failed fetch keeps the old catalog and says why", async () => {
		const t = setup();
		await t.service.refresh();
		const at = t.now;
		t.advance(DAY);
		t.fail("The git server did not answer.");
		const result = await t.service.refresh();
		expect(result).toMatchObject({ updatedAt: at, apps: 4 });
		expect(result.stale).toContain("did not answer");
		expect(t.service.list()).toMatchObject({ updatedAt: at });
		expect(t.service.list().stale).toContain("did not answer");
		expect(keys(t.service)).toHaveLength(4);
		expect(t.errors).toHaveLength(1);
		// the next good one clears it
		t.serve(["alpha", "beta", "gamma", "delta"]);
		expect((await t.service.refresh()).stale).toBeNull();
	});

	test.each([[["alpha"]], [[]]])(
		"under half the apps of before (%j) keeps the old catalog",
		async (names) => {
			const t = setup();
			await t.service.refresh();
			t.serve(names);
			const result = await t.service.refresh();
			expect(result.stale).toEqual(expect.any(String));
			expect(keys(t.service)).toHaveLength(4);
		},
	);

	test("half of the apps is accepted", async () => {
		const t = setup();
		await t.service.refresh();
		t.serve(["alpha", "beta"]);
		expect((await t.service.refresh()).stale).toBeNull();
		expect(keys(t.service)).toHaveLength(2);
	});

	test("one refresh at a time", async () => {
		const t = setup();
		const [a, b] = await Promise.all([
			t.service.refresh(),
			t.service.refresh(),
		]);
		expect(a).toEqual(b);
		expect(t.fetch).toHaveBeenCalledTimes(1);
	});
});

describe("CatalogService.get", () => {
	test("an unknown key is NOT_FOUND", () => {
		const t = setup();
		expect(() => t.service.get("coolify.nope")).toThrow(
			expect.objectContaining({ code: "NOT_FOUND" }),
		);
	});
});

describe("installed", () => {
	const row = (id: string, name: string) => ({
		id,
		name,
		sourceKind: "inline" as const,
		source: { kind: "inline" },
		autoDeploy: {},
		restartPolicy: "compose",
		hooks: {},
		limits: {},
		tags: [],
		createdAt: 1,
		updatedAt: 1,
	});

	test("an app's page says installed for the installed template, not for its group", async () => {
		const t = setup(["gitea-with-postgresql", "gitea-with-mysql"]);
		await t.service.refresh();
		t.db.insert(stack).values(row("abcdefghijkl", "gitea")).run();
		t.service.addOrigin({
			stackId: "abcdefghijkl",
			key: "coolify.gitea-with-mysql",
			sourceHash: "h",
			converterVersion: 1,
			upstreamCommit: "c",
			compose: "services: {}",
			installedAt: 1,
		});
		expect(t.service.list().apps.map((a) => a.installed)).toEqual([true]);
		expect(t.service.details("coolify.gitea-with-mysql").installed).toBe(true);
		expect(t.service.details("coolify.gitea-with-postgresql").installed).toBe(
			false,
		);
	});

	test("an origin whose stack still exists", async () => {
		const t = setup();
		await t.service.refresh();
		t.service.addOrigin({
			stackId: "abcdefghijkl",
			key: "coolify.alpha",
			sourceHash: "h",
			converterVersion: 1,
			upstreamCommit: "c",
			compose: "services: {}",
			installedAt: 1,
		});
		const installed = () =>
			t.service.list().apps.find((a) => a.key === "coolify.alpha")?.installed;
		expect(installed()).toBe(false);
		t.db.insert(stack).values(row("abcdefghijkl", "alpha")).run();
		expect(installed()).toBe(true);
		expect(t.service.origin("abcdefghijkl")?.key).toBe("coolify.alpha");
		// an installed app stays in the list when the catalog drops it
		t.serve(["beta", "gamma", "delta"]);
		await t.service.refresh();
		expect(installed()).toBe(true);
		t.service.removeOrigin("abcdefghijkl");
		expect(t.service.origin("abcdefghijkl")).toBeNull();
		expect(installed()).toBeUndefined();
	});
});

describe("the daily refresh", () => {
	test("runs at start when the last is over 24 h old, then daily", async () => {
		const t = setup();
		vi.useFakeTimers();
		cleanup.push(() => {
			vi.useRealTimers();
		});
		t.service.start();
		// a few milliseconds: the first refresh takes one turn of the loop per template
		await vi.advanceTimersByTimeAsync(10);
		expect(t.fetch).toHaveBeenCalledTimes(1);
		t.advance(23 * 3600_000);
		await vi.advanceTimersByTimeAsync(3600_000);
		expect(t.fetch).toHaveBeenCalledTimes(1);
		t.advance(3600_000);
		await vi.advanceTimersByTimeAsync(3600_000);
		expect(t.fetch).toHaveBeenCalledTimes(2);
	});

	test("runs at start although the last is fresh when an app was converted by an older converter", async () => {
		const t = setup();
		await t.service.refresh();
		vi.useFakeTimers();
		cleanup.push(() => {
			vi.useRealTimers();
		});
		// stored by a converter that did not know the desktop mark yet
		t.db.$client
			.prepare(
				"update catalog_app set manifest = json_set(manifest, '$.converterVersion', 8)",
			)
			.run();
		t.service.start();
		await vi.advanceTimersByTimeAsync(10);
		expect(t.fetch).toHaveBeenCalledTimes(2);
		// and they are converted again
		expect(t.service.get("coolify.alpha").converterVersion).toBe(
			CONVERTER_VERSION,
		);
	});

	test("does not run at every start for a source whose other apps convert again: the one that cannot stays as it was", async () => {
		const t = setup(["alpha", "beta"]);
		await t.service.refresh();
		vi.useFakeTimers();
		cleanup.push(() => {
			vi.useRealTimers();
		});
		// beta no longer converts, so its stored row stays from an older converter; alpha is current
		t.db.$client
			.prepare(
				"update catalog_app set manifest = json_set(manifest, '$.converterVersion', 8) where key = 'coolify.beta'",
			)
			.run();
		t.service.start();
		await vi.advanceTimersByTimeAsync(10);
		expect(t.fetch).toHaveBeenCalledTimes(1);
	});

	test("an app converted by an older neod cannot be installed before a refresh converted it again", async () => {
		const t = setup(["alpha"]);
		await t.service.refresh();
		expect(t.service.installable("coolify.alpha").key).toBe("coolify.alpha");
		t.db.$client
			.prepare(
				"update catalog_app set manifest = json_set(manifest, '$.converterVersion', 8)",
			)
			.run();
		expect(() => t.service.installable("coolify.alpha")).toThrow(
			/older neod.*refresh/,
		);
		await t.service.refresh();
		expect(t.service.installable("coolify.alpha").key).toBe("coolify.alpha");
	});

	test("does not run at start when the last is fresh, and waits after a failure", async () => {
		const t = setup();
		await t.service.refresh();
		vi.useFakeTimers();
		cleanup.push(() => {
			vi.useRealTimers();
		});
		t.service.start();
		await vi.advanceTimersByTimeAsync(0);
		expect(t.fetch).toHaveBeenCalledTimes(1);
		t.fail();
		t.advance(DAY);
		await vi.advanceTimersByTimeAsync(3600_000);
		expect(t.fetch).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(3600_000);
		expect(t.fetch).toHaveBeenCalledTimes(2);
	});
});
test("retains a broken app with its own revision", async () => {
	const t = setup(["alpha", "beta"]);
	await t.service.refresh();
	t.set(async () => ({
		...checkout(["beta"], "b".repeat(40)),
		templates: [
			{ file: "alpha.yaml", text: "invalid" },
			...checkout(["beta"]).templates,
		],
	}));
	await t.service.refresh();
	expect(t.service.available("coolify.alpha")).toBe(true);
	expect(t.service.commit("coolify.alpha")).toBe("c".repeat(40));
	expect(t.service.commit("coolify.beta")).toBe("b".repeat(40));
});
test("an unavailable source cannot hide working choices or replace their origins", async () => {
	const t = setup(["notes"]);
	let fail = false;
	const s = new CatalogService({
		db: t.db,
		clock: () => t.now,
		fetch: async () => checkout(["notes"]),
		icon: async () => null,
		onError: () => {},
		additional: {
			runtipi: async () => {
				if (fail) throw Error("password=private");
				return {
					...checkout([], "a".repeat(40)),
					templates: [
						{
							file: "notes",
							text: "",
							input: {
								id: "notes",
								config: '{"name":"Notes"}',
								compose:
									'{"schemaVersion":2,"services":[{"name":"notes","image":"a"}]}',
							},
						},
					],
				};
			},
			casaos: async () => {
				throw Error("token=private");
			},
		},
	});
	await s.refresh();
	fail = true;
	const result = await s.refresh();
	expect(result.stale).toContain("casaos");
	expect(result.stale).not.toContain("private");
	expect(s.list().apps.map((a) => a.key)).toEqual(["runtipi.notes"]);
	expect(s.details("coolify.notes").choices?.map((c) => c.key)).toEqual([
		"runtipi.notes",
		"coolify.notes",
	]);
	expect(s.commit("runtipi.notes")).toBe("a".repeat(40));
	await s.stop();
});

test("one tile per app, with a setup for every choice and one name", async () => {
	const t = setup(["gitea-with-postgresql", "gitea-with-mysql"]);
	const s = new CatalogService({
		db: t.db,
		clock: () => t.now,
		fetch: async () => checkout(["gitea-with-postgresql", "gitea-with-mysql"]),
		icon: async () => null,
		onError: () => {},
		featured: ["coolify.gitea-with-mysql"],
		additional: {
			runtipi: async () => ({
				...checkout([], "a".repeat(40)),
				templates: [
					{
						file: "gitea",
						text: "",
						input: {
							id: "gitea",
							config: '{"name":"Gitea"}',
							compose:
								'{"schemaVersion":2,"services":[{"name":"gitea","image":"a"}]}',
						},
					},
				],
			}),
		},
	});
	cleanup.push(() => s.stop());
	await s.refresh();
	const list = s.list();
	expect(list.apps).toHaveLength(1);
	expect(list.apps[0]).toMatchObject({
		name: "Gitea",
		key: "runtipi.gitea",
		choices: [
			{ key: "runtipi.gitea", setup: "Standard" },
			{ key: "coolify.gitea-with-postgresql", setup: "PostgreSQL" },
			{ key: "coolify.gitea-with-mysql", setup: "MySQL" },
		],
	});
	expect(list.featured).toEqual(["runtipi.gitea"]);
	const details = s.details("coolify.gitea-with-mysql");
	expect(details.name).toBe("Gitea");
	expect(details.choices).toEqual(list.apps[0]?.choices);
});

test("a single -with- template keeps its own name and has no choices", async () => {
	const t = setup(["pterodactyl-with-wings"]);
	await t.service.refresh();
	const [tile] = t.service.list().apps;
	expect(tile?.name).toBe("Pterodactyl With Wings");
	expect(tile?.choices).toBeUndefined();
	expect(t.service.details("coolify.pterodactyl-with-wings").name).toBe(
		"Pterodactyl With Wings",
	);
});

test("a tile of one template keeps the parentheses of its name", async () => {
	const t = setup(["notes"]);
	const s = new CatalogService({
		db: t.db,
		clock: () => t.now,
		fetch: async () => checkout(["notes"]),
		icon: async () => null,
		onError: () => {},
		additional: {
			linuxserver: async () => ({
				commit: "f".repeat(40),
				icon: async () => null,
				templates: [
					{
						file: "Plex",
						text: "",
						input: {
							id: "Plex",
							config: "",
							compose:
								"services: {plex: {image: linuxserver/plex}}\nx-casaos: {main: plex, title: {en_US: Plex (LinuxServer.io)}}\n",
						},
					},
				],
			}),
		},
	});
	cleanup.push(() => s.stop());
	await s.refresh();
	expect(s.list().apps.map((a) => a.name)).toContain("Plex (LinuxServer.io)");
});

test("dispatches a repository through its format without changing its identity", async () => {
	const t = setup(["notes"]);
	const s = new CatalogService({
		db: t.db,
		clock: () => t.now,
		fetch: async () => checkout(["notes"]),
		icon: async () => null,
		onError: () => {},
		additional: {
			linuxserver: async () => ({
				commit: "f".repeat(40),
				icon: async () => null,
				templates: [
					{
						file: "Firefox",
						text: "",
						input: {
							id: "Firefox",
							config: "",
							compose:
								"services: {firefox: {image: linuxserver/firefox}}\nx-casaos: {main: firefox, title: {en_US: Firefox}}\n",
						},
					},
				],
			}),
		},
	});
	cleanup.push(() => s.stop());
	await s.refresh();
	expect(s.get("linuxserver.firefox")).toMatchObject({
		key: "linuxserver.firefox",
		source: "linuxserver",
		name: "Firefox",
	});
	expect(s.details("linuxserver.firefox").links.template).toBe(
		"https://github.com/WisdomSky/LinuxServer-AppStore/blob/main/Apps/Firefox/docker-compose.yml",
	);
});

test("keeps a second Runtipi repository separate even when its templates are YAML-only", async () => {
	const t = setup(["notes"]);
	const s = new CatalogService({
		db: t.db,
		clock: () => t.now,
		fetch: async () => checkout(["notes"]),
		icon: async () => null,
		onError: () => {},
		additional: {
			geiserx: async () => ({
				commit: "a".repeat(40),
				icon: async () => null,
				templates: [
					{
						file: "notes",
						text: "",
						input: {
							id: "notes",
							config: '{"name":"Notes"}',
							compose: "services: {notes: {image: geiserx/notes}}\n",
							yamlOnly: true,
						},
					},
				],
			}),
		},
	});
	cleanup.push(() => s.stop());
	await s.refresh();
	expect(s.get("geiserx.notes")).toMatchObject({
		key: "geiserx.notes",
		source: "geiserx",
		level: "manual",
		manualReason: "YAML-only Runtipi template",
	});
});
test("a Dokploy template becomes dokploy.notes, and a failing source keeps the last good one", async () => {
	const t = setup(["notes"]);
	let fail = false;
	const blueprint = {
		file: "notes",
		text: "",
		input: {
			id: "notes",
			config:
				'[config.env]\nTOKEN = "${password:24}"\n[[config.domains]]\nserviceName = "web"\nport = 8080\nhost = "x"\n',
			compose:
				"services:\n  web:\n    image: acme/notes\n    environment:\n      - TOKEN=${TOKEN}\n",
			meta: '{"id":"notes","name":"Notes","tags":["tools"]}',
		},
	};
	const s = new CatalogService({
		db: t.db,
		clock: () => t.now,
		fetch: async () => checkout(["notes"]),
		icon: async () => null,
		onError: () => {},
		additional: {
			dokploy: async () => {
				if (fail) throw Error("token=private");
				return {
					...checkout([], "d".repeat(40)),
					templates: [blueprint],
				};
			},
		},
	});
	cleanup.push(() => s.stop());
	await s.refresh();
	expect(s.get("dokploy.notes")).toMatchObject({
		key: "dokploy.notes",
		source: "dokploy",
		name: "Notes",
		level: "guided",
		web: { service: "web", port: 8080 },
		templateFile: "blueprints/notes",
	});
	expect(s.details("dokploy.notes").links.template).toBe(
		"https://github.com/Dokploy/templates/tree/main/blueprints/notes",
	);
	fail = true;
	const result = await s.refresh();
	expect(result.stale).toContain("dokploy");
	expect(result.stale).not.toContain("private");
	expect(s.get("dokploy.notes").name).toBe("Notes");
	expect(s.commit("dokploy.notes")).toBe("d".repeat(40));
});

test("a CapRover app becomes caprover.notes, and a failing source keeps the last good one", async () => {
	const t = setup(["notes"]);
	let fail = false;
	const app = {
		file: "notes.yml",
		text: "",
		input: {
			id: "notes",
			config: "",
			compose: `captainVersion: 5
services:
    $$cap_appname:
        image: acme/notes
        caproverExtra:
            containerHttpPort: '3000'
caproverOneClickApp:
    displayName: Notes
    description: A notes app
    variables:
        - id: $$cap_notes_version
          label: Version
          defaultValue: '1'
`,
		},
	};
	const s = new CatalogService({
		db: t.db,
		clock: () => t.now,
		fetch: async () => checkout(["notes"]),
		icon: async () => null,
		onError: () => {},
		additional: {
			caprover: async () => {
				if (fail) throw Error("token=private");
				return {
					...checkout([], "e".repeat(40)),
					templates: [app],
				};
			},
		},
	});
	cleanup.push(() => s.stop());
	await s.refresh();
	expect(s.get("caprover.notes")).toMatchObject({
		key: "caprover.notes",
		source: "caprover",
		name: "Notes",
		level: "guided",
		web: { service: "notes", port: 3000 },
		templateFile: "public/v5/apps/notes.yml",
	});
	expect(s.details("caprover.notes").links.template).toBe(
		"https://github.com/caprover/one-click-apps/blob/master/public/v5/apps/notes.yml",
	);
	fail = true;
	const result = await s.refresh();
	expect(result.stale).toContain("caprover");
	expect(result.stale).not.toContain("private");
	expect(s.get("caprover.notes").name).toBe("Notes");
	expect(s.commit("caprover.notes")).toBe("e".repeat(40));
});

test("a plain Compose app becomes haxxnet.notes, and a failing source keeps the last good one", async () => {
	const t = setup(["notes"]);
	let fail = false;
	const app = {
		file: "notes",
		text: "",
		input: {
			id: "notes",
			config: "# Notes\n\nA notes app.\n",
			meta: JSON.stringify({ name: "Notes", summary: "A notes app." }),
			compose:
				"services:\n  notes:\n    image: acme/notes:1\n    ports:\n      - 8080:8080\n    environment:\n      - POSTGRES_PASSWORD=changeme\n",
		},
	};
	const s = new CatalogService({
		db: t.db,
		clock: () => t.now,
		fetch: async () => checkout(["notes"]),
		icon: async () => null,
		onError: () => {},
		additional: {
			haxxnet: async () => {
				if (fail) throw Error("token=private");
				return {
					...checkout([], "f".repeat(40)),
					templates: [app],
				};
			},
		},
	});
	cleanup.push(() => s.stop());
	await s.refresh();
	expect(s.get("haxxnet.notes")).toMatchObject({
		key: "haxxnet.notes",
		source: "haxxnet",
		name: "Notes",
		summary: "A notes app.",
		level: "basic",
		web: { service: "notes", port: 8080 },
		templateFile: "examples/notes",
	});
	expect(s.details("haxxnet.notes").links.template).toBe(
		"https://github.com/Haxxnet/Compose-Examples/tree/main/examples/notes",
	);
	fail = true;
	const result = await s.refresh();
	expect(result.stale).toContain("haxxnet");
	expect(result.stale).not.toContain("private");
	expect(s.get("haxxnet.notes").name).toBe("Notes");
	expect(s.commit("haxxnet.notes")).toBe("f".repeat(40));
});

test("an entirely broken refresh reports each failure and retains the last revision", async () => {
	const t = setup(["alpha"]);
	await t.service.refresh();
	t.set(async () => ({
		...checkout([]),
		templates: [{ file: "alpha.yaml", text: "services: [" }],
	}));
	const r = await t.service.refresh();
	expect(r.failed).toEqual([{ file: "alpha.yaml", reason: "invalid YAML" }]);
	expect(t.service.available("coolify.alpha")).toBe(true);
});
test("permission badge includes analyzer risks beyond privileged mode", async () => {
	const t = setup(["notes"]);
	t.set(async () => ({
		...checkout([]),
		templates: [
			{
				file: "notes.yaml",
				text: template() + "    sysctls: {net.ipv4.ip_forward: '1'}\n",
			},
		],
	}));
	await t.service.refresh();
	expect(t.service.get("coolify.notes").extraPermissions).toBe(true);
});
test("restart retries an interrupted refresh and cancellation keeps the stored revision", async () => {
	const t = setup(["notes"]);
	await t.service.refresh();
	const controller = new AbortController();
	const retry = vi.fn(async () => {
		controller.abort();
		return checkout(["changed"]);
	});
	const jobs = {
		register: vi.fn(),
		list: () => [{ state: "interrupted" }],
		start: vi.fn(async () => ({ id: "j" })),
		watch: (_id: string, fn: (v: unknown) => void) => {
			fn({ state: "cancelled" });
			return () => {};
		},
		ended: async () => {},
	};
	const s = new CatalogService({
		db: t.db,
		clock: () => t.now,
		fetch: retry,
		icon: async () => null,
		onError: () => {},
		jobs: jobs as never,
	});
	s.start();
	await new Promise((r) => setImmediate(r));
	expect(jobs.start).toHaveBeenCalledOnce();
	const ctx = { signal: controller.signal, progress: vi.fn(), step: vi.fn() };
	await jobs.register.mock.calls[0]?.[0].run(ctx);
	expect(s.available("coolify.notes")).toBe(true);
	expect(s.available("coolify.changed")).toBe(false);
	await s.stop();
});

test("a CapRover app whose template starts failing keeps its last good version", async () => {
	const t = setup(["notes"]);
	const caprover = (id: string, compose: string) => ({
		file: `${id}.yml`,
		text: "",
		input: { id, config: "", compose },
	});
	const good = (name: string) => `captainVersion: 5
services:
    $$cap_appname:
        image: acme/${name}
        caproverExtra:
            containerHttpPort: '3000'
caproverOneClickApp:
    displayName: ${name}
    variables: []
`;
	let broken = false;
	const s = new CatalogService({
		db: t.db,
		clock: () => t.now,
		fetch: async () => checkout(["notes"]),
		icon: async () => null,
		onError: () => {},
		additional: {
			caprover: async () => ({
				...checkout([], "e".repeat(40)),
				templates: [
					caprover("notes", broken ? "services: [" : good("notes")),
					caprover("other", good("other")),
				],
			}),
		},
	});
	cleanup.push(() => s.stop());
	await s.refresh();
	expect(s.available("caprover.notes")).toBe(true);
	broken = true;
	const result = await s.refresh();
	expect(result.failed.map((f) => f.file)).toEqual(["caprover/notes.yml"]);
	// the failure shows what and why, not the key
	expect(result.failed[0]).toEqual({
		file: "caprover/notes.yml",
		reason: expect.any(String),
	});
	expect(s.available("caprover.notes")).toBe(true);
	expect(s.get("caprover.notes").name).toBe("notes");
});

test("the details name the files an install writes, with their sizes, not their content", async () => {
	const t = setup(["notes"]);
	const config = JSON.stringify({ name: "Notes", form_fields: [] });
	const compose = JSON.stringify({
		schemaVersion: 2,
		services: [
			{
				name: "notes",
				isMain: true,
				internalPort: 80,
				image: "acme/notes",
				volumes: [{ hostPath: "${APP_DATA_DIR}/data", containerPath: "/db" }],
			},
		],
	});
	const s = new CatalogService({
		db: t.db,
		clock: () => t.now,
		fetch: async () => checkout(["notes"]),
		icon: async () => null,
		onError: () => {},
		additional: {
			runtipi: async () => ({
				...checkout([], "a".repeat(40)),
				templates: [
					{
						file: "notes",
						text: "",
						input: {
							id: "notes",
							config,
							compose,
							seeds: [
								{
									path: "data/conf/app.ini",
									base64: Buffer.from("hello").toString("base64"),
								},
							],
						},
					},
				],
			}),
		},
	});
	cleanup.push(() => s.stop());
	await s.refresh();
	const details = s.details("runtipi.notes");
	expect(details.files).toEqual([{ path: "data/conf/app.ini", bytes: 5 }]);
	expect(JSON.stringify(details)).not.toContain("aGVsbG8");
	expect(details).not.toHaveProperty("extraFiles");
	expect(s.details("coolify.notes").files).toBeUndefined();
});

test("a refresh that cannot start says so on the page and clears at the next one", async () => {
	const t = setup(["alpha"]);
	let broken = true;
	const jobs = {
		register: () => {},
		list: () => [],
		start: async () => {
			if (broken) throw new NeoError("UNAVAILABLE", "Too many jobs");
			throw new NeoError("UNAVAILABLE", "unused");
		},
	};
	const s = new CatalogService({
		db: t.db,
		clock: () => t.now,
		fetch: async () => checkout(["alpha"]),
		icon: async () => null,
		onError: () => {},
		jobs: jobs as never,
	});
	cleanup.push(() => s.stop());
	await expect(s.refresh()).rejects.toThrow("Too many jobs");
	expect(s.list().stale).toBe("Too many jobs");
	expect(s.list().refreshing).toBe(false);
	broken = false;
});
