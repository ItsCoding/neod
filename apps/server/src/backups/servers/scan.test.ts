import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { RemoteError } from "@neo/host";
import { BackupItemView } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { databasesOfContainer } from "./service.js";
import { type ServersRig, serversRig } from "./test-support.js";

// The scan of saved servers (S1): Coolify names, "back up everything found", the daily rescan, the ignored list and the message.

let t: ServersRig;
beforeEach(async () => {
	t = await serversRig();
	t.rig.h.now.value = Date.UTC(2026, 11, 16, 10, 0);
});
afterEach(async () => {
	await t.close();
});

const COOLIFY_APP = "m7x2r5vbt9d3f6h1j4n8p0qz";
const COOLIFY_DB = "w6d3k9y2t5r8b1n4c7m0zxhq";
const at = (day: number, hour: number, minute = 0) =>
	Date.UTC(2026, 11, day, hour, minute);

const nameOf = (id: string) => t.items.list().find((i) => i.id === id)?.name;
// the items of servers (neo's own item is in the list too)
const names = () =>
	t.items
		.list()
		.map((i) => i.name)
		.filter((n) => n.includes(" › "));

/**
 * A server as it stands before its first scan: adding a server stores a first scan (and puts what was not ticked on the ignored list),
 * the tests of the scan itself start from a server that has neither.
 */
const added = async (input?: Parameters<ServersRig["addServer"]>[0]) => {
	const made = await t.addServer(input);
	t.rig.h.db.$client
		.prepare(
			"update backup_server set last_scan = null, scan_ignored = null where id = ?",
		)
		.run(made.id);
	return made;
};

const CONTAINERS = ["notes-db", "plex", COOLIFY_DB];
/** The tests of projects look at projects only: the fake server's containers Compose did not start are not there. */
const hideContainers = () => {
	for (const name of CONTAINERS) t.remote.goneContainers.add(name);
};

describe("the scan of a saved server", () => {
	beforeEach(hideContainers);

	test("keeps what the server has, with Coolify's names, and lists all of it as new", async () => {
		const { id } = await added();
		const view = await t.servers.rescan(id);
		expect(view.scan).toMatchObject({
			at: at(16, 10),
			error: null,
			ignored: [],
		});
		expect(view.scan?.new).toEqual([
			{
				kind: "project",
				name: "authentik",
				title: "authentik",
				subtitle: null,
			},
			{
				kind: "project",
				name: "coolify",
				title: "Coolify itself",
				subtitle: null,
			},
			{
				kind: "project",
				name: COOLIFY_APP,
				title: "blog",
				subtitle: "Coolify · home / production",
			},
		]);
	});

	test("a project that is backed up is not new; one that is ignored is listed apart, and can be taken back", async () => {
		const { id } = await added({
			projects: [{ ...structuredClone({ ...projectOf("authentik") }) }],
		});
		let view = await t.servers.rescan(id);
		expect(view.scan?.new.map((n) => n.name)).toEqual(["coolify", COOLIFY_APP]);
		view = t.servers.ignore(id, { kind: "project", name: "coolify" }, true);
		expect(view.scan?.new.map((n) => n.name)).toEqual([COOLIFY_APP]);
		expect(view.scan?.ignored).toMatchObject([
			{ name: "coolify", title: "Coolify itself" },
		]);
		// asking twice does not list it twice
		view = t.servers.ignore(id, { kind: "project", name: "coolify" }, true);
		expect(view.scan?.ignored).toHaveLength(1);
		view = t.servers.ignore(id, { kind: "project", name: "coolify" }, false);
		expect(view.scan?.new.map((n) => n.name)).toEqual(["coolify", COOLIFY_APP]);
		expect(view.scan?.ignored).toEqual([]);
	});

	test("a project that disappears from the server is not reported", async () => {
		const { id } = await added();
		t.remote.coolify = true;
		await t.servers.rescan(id);
		t.remote.coolify = false;
		const view = await t.servers.rescan(id);
		expect(view.scan?.new.map((n) => n.name)).toEqual(["authentik"]);
		expect(t.servers.attention()[0]?.title).toBe(
			"example-server: 1 new project is not backed up",
		);
	});

	test("a failed scan keeps the list of the one before and says why; it adds no message", async () => {
		const { id } = await added();
		await t.servers.rescan(id);
		const before = t.servers.attention();
		expect(before).toHaveLength(1);
		t.rig.h.now.value = at(17, 12, 1);
		t.remote.failProjects = "docker did not answer";
		const view = await t.servers.rescan(id);
		expect(view.scan).toMatchObject({
			at: at(17, 12, 1),
			error: "docker did not answer",
		});
		expect(view.scan?.new).toHaveLength(3);
		expect(t.servers.attention()).toEqual(before);
		// a server that was never scanned and cannot be asked has no message at all
		const second = await added({
			name: "other",
			address: "other.example",
		});
		const failed = await t.servers.rescan(second.id);
		expect(failed.scan).toMatchObject({
			error: "docker did not answer",
			new: [],
		});
		expect(
			t.servers.attention().filter((a) => a.id.includes(second.id)),
		).toEqual([]);
	});

	test("a server that was never scanned shows no scan", async () => {
		const { id } = await added();
		expect(t.servers.get(id).scan).toBeNull();
		expect(t.servers.attention()).toEqual([]);
	});

	test("the look made while a server is added is its first scan: both kinds, at the time of adding, no reason of failure", async () => {
		t.remote.goneContainers.clear();
		const { id } = await t.addServer({
			projects: [projectOf("authentik")] as never,
		});
		const view = t.servers.get(id);
		expect(view.scan).toMatchObject({ at: at(16, 10), error: null });
		// what was ticked is backed up, so it is not new; the rest was left out on purpose
		expect(view.scan?.new).toEqual([]);
		expect(view.scan?.ignored.map((i) => `${i.kind}:${i.name}`).sort()).toEqual(
			[
				"container:notes-db",
				"container:plex",
				`container:${COOLIFY_DB}`,
				"project:coolify",
				`project:${COOLIFY_APP}`,
			].sort(),
		);
		// no message right after adding, and the stored scan lists all of it (so a later scan has something to compare with)
		expect(t.servers.attention()).toEqual([]);
		expect(t.servers.mustGet(id).scan?.found).toHaveLength(6);
	});

	test("what was ticked when adding (projects and containers) is not ignored; what was not can be taken back from the ignored list", async () => {
		t.remote.goneContainers.clear();
		const { id } = await t.addServer({
			projects: [projectOf("authentik")] as never,
			containers: [
				{
					container: "plex",
					volumes: [],
					bindMounts: [],
					stopDuringBackup: false,
					commands: {},
					dumps: [],
				},
			] as never,
		});
		const view = t.servers.get(id);
		expect(view.scan?.new).toEqual([]);
		expect(view.scan?.ignored.map((i) => i.name).sort()).toEqual(
			["coolify", COOLIFY_APP, "notes-db", COOLIFY_DB].sort(),
		);
		// Undo in the details: it is new then, and the message follows
		const back = t.servers.ignore(
			id,
			{ kind: "container", name: "notes-db" },
			false,
		);
		expect(back.scan?.new.map((n) => n.name)).toEqual(["notes-db"]);
		expect(t.servers.attention()[0]?.title).toBe(
			"example-server: 1 new container is not backed up",
		);
	});

	test("a server added with folders only has everything else on the ignored list", async () => {
		t.remote.goneContainers.clear();
		const { id } = await t.addServer({
			folders: { paths: ["/etc/caddy"], excludes: [] },
		} as never);
		const view = t.servers.get(id);
		expect(view.scan?.new).toEqual([]);
		expect(view.scan?.ignored).toHaveLength(6);
		expect(t.servers.attention()).toEqual([]);
	});

	test("a server whose look fails has no scan, and one whose user cannot use docker none either; nothing is ignored", async () => {
		t.remote.failStandalone = "docker did not answer";
		const failed = await t.addServer({ name: "failed" });
		expect(t.servers.get(failed.id).scan).toBeNull();
		expect(t.servers.mustGet(failed.id).ignored).toEqual([]);
		t.remote.failStandalone = null;
		t.remote.facts = {
			...t.remote.facts,
			rights: { ...t.remote.facts.rights, docker: false },
		};
		const noDocker = await t.addServer({
			name: "no-docker",
			address: "other.example",
		});
		expect(t.servers.get(noDocker.id).scan).toBeNull();
		expect(t.servers.mustGet(noDocker.id).ignored).toEqual([]);
		// the daily scan makes the first one for a server that has none
		t.remote.facts = {
			...t.remote.facts,
			rights: { ...t.remote.facts.rights, docker: true },
		};
		const view = await t.servers.rescan(failed.id);
		expect(view.scan?.error).toBeNull();
		expect(view.scan?.new.length).toBeGreaterThan(0);
	});

	test("adding a server asks the server for projects and containers once, with the items' names from the same look", async () => {
		const before = t.remote.connections.length;
		await t.addServer({ projects: [projectOf(COOLIFY_APP)] as never });
		// the test of the connection, then one look at the projects and one at the containers
		const used = t.remote.connections.length - before;
		expect(used).toBeLessThanOrEqual(3);
		expect(names()).toEqual(["example-server › blog"]);
	});

	test("two scans at once make one look at the server", async () => {
		const { id } = await added();
		const before = t.remote.connections.length;
		await Promise.all([t.servers.rescan(id), t.servers.rescan(id)]);
		// one test (rights are saved) is not needed: one look at the projects, one at the containers and one `df` (the disks)
		expect(t.remote.connections.length - before).toBe(3);
	});

	test("a new address forgets the scan and the ignored list; a rename does not", async () => {
		const { id } = await added();
		await t.servers.rescan(id);
		t.servers.ignore(id, { kind: "project", name: "coolify" }, true);
		await t.servers.update({ id, name: "renamed" });
		expect(t.servers.get(id).scan?.ignored).toHaveLength(1);
		const key = (await t.remote.scanHostKeys("new.example.org", 22))[0];
		await t.servers.update({
			id,
			address: "new.example.org",
			trustedFingerprint: key?.fingerprint as never,
		});
		expect(t.servers.get(id).scan).toBeNull();
		expect(t.servers.mustGet(id).ignored).toEqual([]);
	});
});

const projectOf = (name: string) => ({
	project: name,
	volumes: [],
	bindMounts: [],
	projectDir: null,
	stopDuringBackup: false,
	commands: {},
	dumps: [],
});

describe("back up everything found", () => {
	beforeEach(hideContainers);

	test("makes an item for every project that is not backed up, with everything ticked, named after Coolify's names", async () => {
		const { id } = await added();
		const done = await t.servers.backUpFound({ id });
		expect(done.made).toHaveLength(3);
		expect(names().sort()).toEqual([
			"example-server › Coolify itself",
			"example-server › authentik",
			"example-server › blog",
		]);
		const blog = t.items.list().find((i) => i.name.endsWith("› blog"));
		expect(blog).toBeDefined();
		const config = await t.items.getConfig(blog?.id as string);
		expect(config).toMatchObject({
			kind: "server-project",
			project: COOLIFY_APP,
			volumes: [{ name: `${COOLIFY_APP}_data`, enabled: true }],
			projectDir: {
				path: `/data/coolify/applications/${COOLIFY_APP}`,
				enabled: true,
			},
			stopDuringBackup: false,
			commands: {},
		});
		const authentik = t.items
			.list()
			.find((i) => i.name.endsWith("› authentik"));
		expect(await t.items.getConfig(authentik?.id as string)).toMatchObject({
			volumes: [{ name: "authentik_db", enabled: true }],
			bindMounts: [{ source: "/srv/media", enabled: true }],
			projectDir: { path: "/opt/authentik", enabled: true },
			dumps: [{ service: "db", engine: "postgres", enabled: true }],
		});
		// the server's default schedule: the items have none of their own
		expect(
			t.rig.h.db.$client
				.prepare(
					"select schedule from backup_item where kind = 'server-project'",
				)
				.pluck()
				.all(),
		).toEqual([null, null, null]);
		// nothing is new any more, and the message is gone
		expect(done.server.scan?.new).toEqual([]);
		expect(t.servers.attention()).toEqual([]);
	});

	test("leaves out what is backed up and what is ignored, and asks the server again", async () => {
		const { id } = await added();
		await t.servers.rescan(id);
		t.servers.ignore(id, { kind: "project", name: "coolify" }, true);
		await t.servers.addItems({
			id,
			projects: [projectOf("authentik")],
		} as never);
		const before = names().length;
		const done = await t.servers.backUpFound({ id });
		expect(done.made).toHaveLength(1);
		expect(names().length).toBe(before + 1);
		expect(names()).toContain("example-server › blog");
		expect(names()).not.toContain("example-server › Coolify itself");
		// nothing left: another call makes nothing
		expect((await t.servers.backUpFound({ id })).made).toEqual([]);
	});

	test("some of it by name; a name that is not on the server is refused", async () => {
		const { id } = await added();
		const done = await t.servers.backUpFound({
			id,
			names: [{ kind: "project", name: "coolify" }],
		});
		expect(done.made).toHaveLength(1);
		expect(names()).toContain("example-server › Coolify itself");
		await expect(
			t.servers.backUpFound({
				id,
				names: [{ kind: "project", name: "nothere" }],
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	test("a thing that has an item already is left alone, also when it is asked for by name", async () => {
		const { id } = await added();
		const config = {
			...projectOf("authentik"),
			stopDuringBackup: true,
			commands: { before: "echo before" },
			volumes: [{ name: "authentik_db", enabled: false }],
		};
		const [itemId] = (
			await t.servers.addItems({ id, projects: [config] } as never)
		).server.items;
		const before = await t.items.getConfig(itemId as string);
		const done = await t.servers.backUpFound({
			id,
			names: [{ kind: "project", name: "authentik" }],
		});
		expect(done.made).toEqual([]);
		expect(await t.items.getConfig(itemId as string)).toEqual(before);
		expect(before).toMatchObject({
			stopDuringBackup: true,
			commands: { before: "echo before" },
			volumes: [{ name: "authentik_db", enabled: false }],
		});
		// a name that is on the list and one that is backed up already: only the first is made
		const mixed = await t.servers.backUpFound({
			id,
			names: [
				{ kind: "project", name: "authentik" },
				{ kind: "project", name: "coolify" },
			],
		});
		expect(mixed.made).toHaveLength(1);
		expect(await t.items.getConfig(itemId as string)).toEqual(before);
	});

	test("a server that cannot be asked makes nothing and says so", async () => {
		const { id } = await added();
		t.remote.failProjects = "docker did not answer";
		await expect(t.servers.backUpFound({ id })).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: "docker did not answer",
		});
		expect(names()).toEqual([]);
	});

	test("an item added with the sheet's own configuration is named after Coolify too; one that exists keeps its name", async () => {
		const { id } = await added();
		const made = await t.servers.addItems({
			id,
			projects: [projectOf(COOLIFY_APP), projectOf("authentik")],
		} as never);
		expect(made.server.items.map(nameOf).sort()).toEqual([
			"example-server › authentik",
			"example-server › blog",
		]);
		// the same project again replaces the configuration, the name stays
		await t.servers.addItems({
			id,
			projects: [projectOf(COOLIFY_APP)],
		} as never);
		expect(names().sort()).toEqual([
			"example-server › authentik",
			"example-server › blog",
		]);
		// renaming the server keeps what stands after its name
		await t.servers.update({ id, name: "renamed" });
		expect(names().sort()).toEqual(["renamed › authentik", "renamed › blog"]);
	});

	test("an item made before names came keeps its name", async () => {
		const { id } = await added();
		// as the earlier version made it: the compose project's id
		t.rig.h.db.$client
			.prepare(
				"insert into backup_item (id, kind, ref, name, config, created_at, updated_at) values (?, 'server-project', ?, ?, ?, 1, 1)",
			)
			.run(
				`${id}-pold00000`,
				id,
				`example-server › ${COOLIFY_APP}`,
				JSON.stringify(projectOf(COOLIFY_APP)),
			);
		await t.servers.addItems({
			id,
			projects: [projectOf(COOLIFY_APP)],
		} as never);
		expect(names()).toEqual([`example-server › ${COOLIFY_APP}`]);
		await t.servers.update({ id, name: "renamed" });
		expect(names()).toEqual([`renamed › ${COOLIFY_APP}`]);
	});
});

describe("the daily rescan", () => {
	beforeEach(hideContainers);

	const scans = () => {
		if (!t.servers.scans) throw new Error("no scan scheduler");
		return t.servers.scans;
	};

	test("scans a server once a day after 12:00, not before and not twice", async () => {
		const { id } = await added();
		t.rig.h.now.value = at(16, 11, 59);
		expect(await scans().tick()).toEqual([]);
		t.rig.h.now.value = at(16, 12, 5);
		expect(await scans().tick()).toEqual([id]);
		expect(t.servers.get(id).scan?.at).toBe(at(16, 12, 5));
		t.rig.h.now.value = at(16, 18, 0);
		expect(await scans().tick()).toEqual([]);
		t.rig.h.now.value = at(17, 11, 0);
		expect(await scans().tick()).toEqual([]);
		t.rig.h.now.value = at(17, 12, 1);
		expect(await scans().tick()).toEqual([id]);
	});

	test("a server added after 12:00 waits for the next day", async () => {
		t.rig.h.now.value = at(16, 14, 0);
		const { id } = await added();
		t.rig.h.now.value = at(16, 20, 0);
		expect(await scans().tick()).toEqual([]);
		t.rig.h.now.value = at(17, 12, 0);
		expect(await scans().tick()).toEqual([id]);
	});

	test("waits while a backup of the server runs, and goes on when it is done", async () => {
		const { id, items } = await added({
			folders: { paths: ["/data"], excludes: [] },
		});
		const started = await t.items.runNow(items[0] as string);
		t.rig.h.now.value = at(16, 12, 30);
		expect(await scans().tick()).toEqual([]);
		expect(t.servers.get(id).scan).toBeNull();
		await t.rig.done(started.jobId);
		t.rig.h.now.value = at(16, 12, 45);
		expect(await scans().tick()).toEqual([id]);
	});

	test("one server's failure does not stop the others, and leaves the failed scan to the details", async () => {
		const a = await added({ name: "aaa" });
		const b = await added({ name: "bbb", address: "b.example.org" });
		t.rig.h.now.value = at(16, 12, 5);
		t.remote.failProjects = "docker did not answer";
		expect(await scans().tick()).toEqual([a.id, b.id]);
		expect(t.servers.get(a.id).scan).toMatchObject({
			error: "docker did not answer",
		});
		expect(t.servers.attention()).toEqual([]);
	});

	test("a server whose user cannot use docker is not scanned every day", async () => {
		const { id } = await added();
		t.remote.facts.rights.docker = false;
		await t.servers.test({ id });
		t.rig.h.now.value = at(16, 12, 5);
		expect(await scans().tick()).toEqual([]);
	});

	test("the message says how many are new, names them and opens the server", async () => {
		const { id } = await added({ name: "Home server" });
		t.rig.h.now.value = at(16, 12, 5);
		await scans().tick();
		expect(t.servers.attention()).toEqual([
			{
				id: `server-scan:${id}`,
				level: "warn",
				title: "Home server: 3 new projects are not backed up",
				detail:
					"authentik, Coolify itself, blog. Open the server to back them up or ignore them.",
				href: `/backups/server/${id}`,
			},
		]);
		t.servers.ignore(id, { kind: "project", name: "authentik" }, true);
		expect(t.servers.attention()[0]?.title).toBe(
			"Home server: 2 new projects are not backed up",
		);
	});
});

const containerOf = (name: string) => ({
	container: name,
	volumes: [],
	bindMounts: [],
	stopDuringBackup: false,
	commands: {},
	dumps: [],
});

describe("containers Compose did not start", () => {
	// the fake server also has authentik, Coolify itself and one Coolify app: those are projects
	const onlyContainers = () => {
		t.remote.goneContainers.clear();
	};

	test("the scan lists them with the projects, by name; a Coolify container by its resource", async () => {
		onlyContainers();
		const { id } = await added();
		const view = await t.servers.rescan(id);
		expect(view.scan?.new.filter((n) => n.kind === "container")).toEqual([
			{
				kind: "container",
				name: "notes-db",
				title: "notes-db",
				subtitle: "postgres:16",
			},
			{
				kind: "container",
				name: "plex",
				title: "plex",
				subtitle: "lscr.io/linuxserver/plex:latest",
			},
			{
				kind: "container",
				name: COOLIFY_DB,
				title: "analytics-db",
				subtitle: "Coolify · home / production",
			},
		]);
	});

	test("the sheet's list of them: volumes, binds and the database found, with Coolify's names", async () => {
		const { id } = await added();
		const list = await t.servers.containers({ id: id as never });
		expect(list.map((c) => c.name)).toEqual(["notes-db", "plex", COOLIFY_DB]);
		expect(list[0]).toMatchObject({
			image: "postgres:16",
			running: true,
			volumes: [
				{
					name: "notes_pg",
					mountpoint: "/var/lib/docker/volumes/notes_pg/_data",
				},
			],
			databases: [{ service: "notes-db", engine: "postgres" }],
			coolify: null,
		});
		expect(list[1]).toMatchObject({
			bindMounts: [{ source: "/srv/media" }],
			databases: [],
		});
		expect(list[2]?.coolify?.resource).toBe("analytics-db");
	});

	test("a container that is backed up is not new; one that is ignored is listed apart, and can be taken back", async () => {
		const { id } = await added({
			containers: [containerOf("notes-db")] as never,
		});
		let view = await t.servers.rescan(id);
		const fresh = () =>
			view.scan?.new.filter((n) => n.kind === "container").map((n) => n.name);
		expect(fresh()).toEqual(["plex", COOLIFY_DB]);
		// a project with the same name would not hide a container
		view = t.servers.ignore(id, { kind: "container", name: "plex" }, true);
		expect(fresh()).toEqual([COOLIFY_DB]);
		expect(view.scan?.ignored).toMatchObject([
			{ kind: "container", name: "plex", title: "plex" },
		]);
		view = t.servers.ignore(id, { kind: "container", name: "plex" }, false);
		expect(fresh()).toEqual(["plex", COOLIFY_DB]);
		expect(view.scan?.ignored).toEqual([]);
	});

	test("a project and a container of the same name are two things", async () => {
		const { id } = await added({
			projects: [projectOf("authentik")] as never,
		});
		t.servers.ignore(id, { kind: "container", name: "authentik" }, true);
		const view = await t.servers.rescan(id);
		// authentik the project is backed up, ignoring a container of that name changed nothing else
		expect(view.scan?.new.map((n) => n.name)).not.toContain("authentik");
		expect(view.scan?.new.map((n) => n.name)).toContain("plex");
	});

	test("the message names projects and containers together, or one kind alone", async () => {
		const { id } = await added({ name: "Home server" });
		await t.servers.rescan(id);
		expect(t.servers.attention()[0]?.title).toBe(
			"Home server: 6 new projects and containers are not backed up",
		);
		for (const name of ["authentik", "coolify", COOLIFY_APP])
			t.servers.ignore(id, { kind: "project", name }, true);
		expect(t.servers.attention()[0]?.title).toBe(
			"Home server: 3 new containers are not backed up",
		);
		t.servers.ignore(id, { kind: "container", name: "plex" }, true);
		t.servers.ignore(id, { kind: "container", name: COOLIFY_DB }, true);
		expect(t.servers.attention()[0]?.title).toBe(
			"Home server: 1 new container is not backed up",
		);
		expect(t.servers.attention()[0]?.detail).toContain("notes-db");
		t.servers.ignore(id, { kind: "container", name: "notes-db" }, true);
		expect(t.servers.attention()).toEqual([]);
	});

	test("a failed look at the containers fails the scan; the list of the scan before stays", async () => {
		const { id } = await added();
		await t.servers.rescan(id);
		t.remote.failStandalone = "docker did not answer";
		const view = await t.servers.rescan(id);
		expect(view.scan?.error).toBe("docker did not answer");
		expect(view.scan?.new).toHaveLength(6);
	});

	test("a container that disappears from the server is not reported", async () => {
		const { id } = await added();
		await t.servers.rescan(id);
		t.remote.goneContainers.add("plex");
		const view = await t.servers.rescan(id);
		expect(view.scan?.new.map((n) => n.name)).not.toContain("plex");
	});

	test("back up everything found makes an item for each container with everything ticked, named after Coolify's names", async () => {
		const { id } = await added();
		const done = await t.servers.backUpFound({ id });
		expect(done.made).toHaveLength(6);
		expect(names().sort()).toEqual([
			"example-server › Coolify itself",
			"example-server › analytics-db",
			"example-server › authentik",
			"example-server › blog",
			"example-server › notes-db",
			"example-server › plex",
		]);
		const notes = t.items.list().find((i) => i.name.endsWith("› notes-db"));
		expect(notes?.kind).toBe("server-container");
		expect(await t.items.getConfig(notes?.id as string)).toMatchObject({
			kind: "server-container",
			container: "notes-db",
			volumes: [{ name: "notes_pg", enabled: true }],
			bindMounts: [],
			stopDuringBackup: false,
			commands: {},
			dumps: [{ service: "notes-db", engine: "postgres", enabled: true }],
		});
		const plex = t.items.list().find((i) => i.name.endsWith("› plex"));
		expect(await t.items.getConfig(plex?.id as string)).toMatchObject({
			volumes: [{ name: "plex_config", enabled: true }],
			bindMounts: [{ source: "/srv/media", enabled: true }],
			dumps: [],
		});
		expect(done.server.scan?.new).toEqual([]);
		expect(t.servers.attention()).toEqual([]);
		// nothing left: another call makes nothing
		expect((await t.servers.backUpFound({ id })).made).toEqual([]);
	});

	test("some by name: a container of the list, a name that is not on the server is refused", async () => {
		const { id } = await added();
		const done = await t.servers.backUpFound({
			id,
			names: [
				{ kind: "container", name: "plex" },
				{ kind: "project", name: "coolify" },
			],
		});
		expect(done.made).toHaveLength(2);
		expect(names().sort()).toEqual([
			"example-server › Coolify itself",
			"example-server › plex",
		]);
		await expect(
			t.servers.backUpFound({
				id,
				names: [{ kind: "container", name: "nothere" }],
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		// the kind counts: a container name is not a project's
		await expect(
			t.servers.backUpFound({
				id,
				names: [{ kind: "project", name: "notes-db" }],
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	test("ignored containers are left out of everything found", async () => {
		const { id } = await added();
		t.servers.ignore(id, { kind: "container", name: "plex" }, true);
		const done = await t.servers.backUpFound({ id });
		expect(done.made).toHaveLength(5);
		expect(names()).not.toContain("example-server › plex");
	});

	test("an item added with the sheet's configuration is named after Coolify too; one that exists keeps its name and its server's name is renamed along", async () => {
		const { id } = await added();
		await t.servers.addItems({
			id,
			projects: [],
			containers: [containerOf(COOLIFY_DB), containerOf("plex")],
		} as never);
		expect(names().sort()).toEqual([
			"example-server › analytics-db",
			"example-server › plex",
		]);
		await t.servers.addItems({
			id,
			projects: [],
			containers: [containerOf(COOLIFY_DB)],
		} as never);
		expect(names()).toHaveLength(2);
		await t.servers.update({ id, name: "renamed" });
		expect(names().sort()).toEqual([
			"renamed › analytics-db",
			"renamed › plex",
		]);
	});

	test("a new item whose name is used by another item of the server says what sets it apart; the old one keeps its name", async () => {
		const { id } = await added();
		// a project of that name (the server does not have it, so it is named after its id) and then the containers of the same names
		await t.servers.addItems({
			id,
			projects: [projectOf("plex"), projectOf("analytics-db")],
		} as never);
		await t.servers.addItems({
			id,
			projects: [],
			containers: [containerOf("plex"), containerOf(COOLIFY_DB)],
		} as never);
		expect(names().sort()).toEqual([
			"example-server › analytics-db",
			"example-server › analytics-db (production)",
			"example-server › plex",
			"example-server › plex (container)",
		]);
		// the same container again replaces its configuration; no third name
		await t.servers.addItems({
			id,
			projects: [],
			containers: [containerOf("plex")],
		} as never);
		expect(names()).toHaveLength(4);
		// a rename of the server keeps what stands after its name
		await t.servers.update({ id, name: "renamed" });
		expect(names().sort()).toEqual([
			"renamed › analytics-db",
			"renamed › analytics-db (production)",
			"renamed › plex",
			"renamed › plex (container)",
		]);
	});

	test("an item name stays within the 200 characters the Backups list allows, also with long Coolify names", async () => {
		const resource = "r".repeat(100);
		const environment = "e".repeat(100);
		const { id } = await added({ name: "s".repeat(60) });
		// two Coolify containers of one resource name, in one environment: the second one needs the suffix
		const standalone = t.remote.standalone.bind(t.remote);
		t.remote.standalone = async (...args) => {
			const all = await standalone(...args);
			const db = all.find((c) => c.name === COOLIFY_DB);
			if (!db) return all;
			const coolify = { resource, project: "home", environment };
			return [
				...all.filter((c) => c.name !== COOLIFY_DB),
				{ ...db, coolify },
				{ ...db, id: "mockcooldb002", name: "other-db", coolify },
			];
		};
		await t.servers.addItems({
			id,
			projects: [],
			containers: [containerOf(COOLIFY_DB), containerOf("other-db")],
		} as never);
		const long = names().filter((n) => n.includes("rrrrrrrrrr"));
		expect(long).toHaveLength(2);
		for (const name of long) expect(name.length).toBeLessThanOrEqual(200);
		// the suffix is what sets the second apart: it stays whole, the label is cut
		expect(long.filter((n) => n.endsWith(`(${environment})`))).toHaveLength(1);
		// the Backups list parses
		for (const item of t.items.list()) BackupItemView.parse(item);
	});

	test("a container that is not on the server cannot be added with a database switched on", async () => {
		const { id } = await added();
		await expect(
			t.servers.addItems({
				id,
				projects: [],
				containers: [
					{
						...containerOf("plex"),
						dumps: [{ service: "plex", engine: "postgres", enabled: true }],
					},
				],
			} as never),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("the dump is named after the container: a name too long for a service name has no database", () => {
		const postgres = {
			id: "x",
			image: "postgres:16",
			running: true,
			ports: ["5432/tcp"],
			envKeys: [],
			volumes: [],
			bindMounts: [],
			coolify: null,
		};
		expect(
			databasesOfContainer({ ...postgres, name: "p".repeat(63) }),
		).toHaveLength(1);
		expect(databasesOfContainer({ ...postgres, name: "p".repeat(64) })).toEqual(
			[],
		);
		// a container that is stopped has its database, without a container to ask
		expect(
			databasesOfContainer({ ...postgres, name: "db", running: false }),
		).toEqual([{ service: "db", container: null, engine: "postgres" }]);
	});
});

describe("a Coolify app deployed from /artifacts", () => {
	beforeEach(hideContainers);

	const DEPLOY = "/artifacts/k3p9w2xq5v7b1n8c4m6d0zrt";
	const OWN = `/data/coolify/applications/${COOLIFY_APP}`;

	const blogId = () =>
		t.items.list().find((i) => i.name.endsWith("› blog"))?.id as string;
	const blogDir = async () =>
		(
			(await t.items.getConfig(blogId())) as {
				projectDir: { path: string; enabled: boolean } | null;
			}
		).projectDir;
	/** The blog app was saved when the scan still took the deployment folder (as the first release of this did). */
	const savedWith = async (
		dir: { path: string; enabled: boolean } | null,
		ownFolderGone = false,
	) => {
		const { id } = await added();
		// (the fake server's file system is made by the first call)
		if (ownFolderGone) rmSync(join(t.remote.root, OWN), { recursive: true });
		await t.servers.addItems({
			id,
			projects: [{ ...projectOf(COOLIFY_APP), projectDir: dir }],
		} as never);
		return id;
	};

	test("its project folder is the app's own folder on the server", async () => {
		t.remote.coolifyWorkingDir = DEPLOY;
		const { id } = await added();
		await t.servers.backUpFound({ id });
		expect(await blogDir()).toEqual({ path: OWN, enabled: true });
		const view = (await t.servers.projects({ id } as never)).find(
			(p) => p.project === COOLIFY_APP,
		);
		expect(view?.workingDir).toBe(OWN);
	});

	test("without such a folder the item has no project folder and still backs up its volumes", async () => {
		t.remote.coolifyWorkingDir = DEPLOY;
		const { id } = await added();
		rmSync(join(t.remote.root, OWN), { recursive: true });
		await t.servers.backUpFound({ id });
		expect(await blogDir()).toBeNull();
		expect(await t.items.getConfig(blogId())).toMatchObject({
			volumes: [{ name: `${COOLIFY_APP}_data`, enabled: true }],
		});
		const job = await t.backup(blogId());
		expect(t.rig.h.jobs.get(job)?.state).toBe("succeeded");
		expect(t.items.runs({ itemId: blogId() })[0]?.error).toBeFalsy();
	});

	test("an item saved with the deployment folder is repointed by the next scan, and keeps its switch", async () => {
		t.remote.coolifyWorkingDir = DEPLOY;
		const id = await savedWith({ path: DEPLOY, enabled: true });
		expect(await blogDir()).toEqual({ path: DEPLOY, enabled: true });
		await t.servers.rescan(id);
		expect(await blogDir()).toEqual({ path: OWN, enabled: true });
	});

	test("a project folder the owner switched off stays off", async () => {
		t.remote.coolifyWorkingDir = DEPLOY;
		const id = await savedWith({ path: DEPLOY, enabled: false });
		await t.servers.rescan(id);
		expect(await blogDir()).toEqual({ path: OWN, enabled: false });
	});

	test("with no folder of its own on the server the saved deployment folder is dropped", async () => {
		t.remote.coolifyWorkingDir = DEPLOY;
		const id = await savedWith({ path: DEPLOY, enabled: true }, true);
		await t.servers.rescan(id);
		expect(await blogDir()).toBeNull();
	});

	test("another folder the owner chose is never touched", async () => {
		t.remote.coolifyWorkingDir = DEPLOY;
		const id = await savedWith({ path: "/opt/mine", enabled: true });
		await t.servers.rescan(id);
		expect(await blogDir()).toEqual({ path: "/opt/mine", enabled: true });
		// a folder that is switched off stays off, and where it points is the owner's
		await t.servers.addItems({
			id,
			projects: [
				{
					...projectOf(COOLIFY_APP),
					projectDir: { path: "/opt/mine", enabled: false },
				},
			],
		} as never);
		await t.servers.rescan(id);
		expect(await blogDir()).toEqual({ path: "/opt/mine", enabled: false });
	});

	describe("the folder is looked up as a backup reads the server", () => {
		const rights = (over: Record<string, boolean>) => {
			t.remote.facts = {
				...t.remote.facts,
				rights: { ...t.remote.facts.rights, ...over },
			};
		};

		test("a docker-group user with passwordless sudo finds it (/data/coolify is root only)", async () => {
			t.remote.coolifyWorkingDir = DEPLOY;
			t.remote.rootOnlyData = true;
			// the default fake server: not root, may use sudo, docker without sudo
			expect(t.remote.facts.rights).toMatchObject({
				root: false,
				sudo: true,
				dockerSudo: false,
			});
			const id = await savedWith({ path: DEPLOY, enabled: true });
			await t.servers.rescan(id);
			expect(await blogDir()).toEqual({ path: OWN, enabled: true });
			expect(t.remote.directoryCalls.every((c) => c.sudo)).toBe(true);
			expect(t.remote.directoryCalls.length).toBeGreaterThan(0);
		});

		test("root needs no sudo", async () => {
			t.remote.coolifyWorkingDir = DEPLOY;
			t.remote.rootOnlyData = true;
			rights({ root: true });
			const id = await savedWith({ path: DEPLOY, enabled: true });
			await t.servers.rescan(id);
			expect(await blogDir()).toEqual({ path: OWN, enabled: true });
			expect(t.remote.directoryCalls.every((c) => !c.sudo)).toBe(true);
		});

		test("without root or sudo a folder that is not found is not known to be gone: the saved one stays", async () => {
			t.remote.coolifyWorkingDir = DEPLOY;
			t.remote.rootOnlyData = true;
			rights({ root: false, sudo: false });
			const id = await savedWith({ path: DEPLOY, enabled: true });
			await t.servers.rescan(id);
			expect(await blogDir()).toEqual({ path: DEPLOY, enabled: true });
		});

		test("none found with the right elevation is none, and every scan looks again", async () => {
			t.remote.coolifyWorkingDir = DEPLOY;
			t.remote.rootOnlyData = true;
			const id = await savedWith({ path: DEPLOY, enabled: true }, true);
			await t.servers.rescan(id);
			expect(await blogDir()).toBeNull();
			// the folder turns up on the server (a rights fix, a redeploy): the next scan puts it in, switched on
			mkdirSync(join(t.remote.root, OWN), { recursive: true });
			await t.servers.rescan(id);
			expect(await blogDir()).toEqual({ path: OWN, enabled: true });
		});

		test("a new item of an app whose folder cannot be seen has none, and the scan fills it in later", async () => {
			t.remote.coolifyWorkingDir = DEPLOY;
			t.remote.rootOnlyData = true;
			rights({ root: false, sudo: false });
			const { id } = await added();
			await t.servers.backUpFound({ id });
			expect(await blogDir()).toBeNull();
			// sudo is allowed now (the stored rights are read again by a test of the server)
			t.rig.h.db.$client
				.prepare("update backup_server set rights = ? where id = ?")
				.run(
					JSON.stringify({
						...t.remote.facts.rights,
						sudo: true,
						dockerSudo: false,
						root: false,
					}),
					id,
				);
			await t.servers.rescan(id);
			expect(await blogDir()).toEqual({ path: OWN, enabled: true });
		});
	});

	test("a server that cannot say whether the folder exists keeps the saved one", async () => {
		t.remote.coolifyWorkingDir = DEPLOY;
		const id = await savedWith({ path: DEPLOY, enabled: true });
		t.remote.directories = async () => {
			throw new RemoteError("failed", "ssh broke");
		};
		await t.servers.rescan(id);
		expect(await blogDir()).toEqual({ path: DEPLOY, enabled: true });
	});

	test("a project that Coolify did not deploy keeps a folder below /artifacts", async () => {
		const { id } = await added();
		await t.servers.addItems({
			id,
			projects: [
				{
					...projectOf("authentik"),
					projectDir: { path: DEPLOY, enabled: true },
				},
			],
		} as never);
		await t.servers.rescan(id);
		const authentik = t.items.list().find((i) => i.name.endsWith("› authentik"))
			?.id as string;
		expect(await t.items.getConfig(authentik)).toMatchObject({
			projectDir: { path: DEPLOY, enabled: true },
		});
	});
});

describe("a container that docker on the server would not inspect", () => {
	test("is told by name in the scan, which does not fail; nothing is made from it, and the note goes when docker reads it again", async () => {
		const { id } = await added();
		t.remote.unreadContainers.add("plex");
		const view = await t.servers.rescan(id);
		expect(view.scan?.error).toBeNull();
		expect(view.scan?.warning).toBe(
			"1 container could not be read in full: plex",
		);
		// it is still listed, but picking it by name says why it cannot be added; "everything" leaves it out
		expect(view.scan?.new.map((n) => n.name)).toContain("plex");
		await expect(
			t.servers.backUpFound({
				id,
				names: [{ kind: "container", name: "plex" as never }],
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		const done = await t.servers.backUpFound({ id });
		expect(done.made.length).toBeGreaterThan(0);
		expect(names().some((n) => n.includes("plex"))).toBe(false);
		// a failed scan keeps the note of the scan before, as it keeps its list
		t.remote.failProjects = "docker did not answer";
		const failed = await t.servers.rescan(id);
		expect(failed.scan?.error).toBe("docker did not answer");
		expect(failed.scan?.warning).toBe(
			"1 container could not be read in full: plex",
		);
		t.remote.failProjects = null;
		t.remote.unreadContainers.clear();
		const again = await t.servers.rescan(id);
		expect(again.scan?.error).toBeNull();
		expect(again.scan?.warning).toBeUndefined();
	});

	test("a container of a compose project counts, by name, and holds the whole project back", async () => {
		const { id } = await added();
		t.remote.unreadContainers.add("authentik-db").add("plex");
		const view = await t.servers.rescan(id);
		expect(view.scan?.warning).toBe(
			"2 containers could not be read in full: authentik-db, plex",
		);
		await expect(
			t.servers.backUpFound({
				id,
				names: [{ kind: "project", name: "authentik" as never }],
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});
});
