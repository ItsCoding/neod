import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { runMigrations } from "../../db/migrate.js";
import { openDb } from "../../db/open.js";
import { SecretStore } from "../../secrets/store.js";
import { BackupKeys } from "./keys.js";
import { CHANGED_KEY, KEY_MOVED } from "./service.js";
import { PROJECT_CONFIG, type ServersRig, serversRig } from "./test-support.js";

let t: ServersRig;
beforeEach(async () => {
	t = await serversRig();
});
afterEach(async () => {
	await t.close();
});

const draft = { address: "example.org", port: 22, user: "backup" } as const;
const offered = async () =>
	(await t.remote.scanHostKeys("example.org", 22))[0] as NonNullable<
		Awaited<ReturnType<typeof t.remote.scanHostKeys>>[0]
	>;

describe("neod's key", () => {
	test("is made on first use, stays the same, and only its public half is ever shown", () => {
		const first = t.servers.publicKey();
		expect(first.available).toBe(true);
		expect(first.publicKey).toMatch(/^ssh-ed25519 AAAA\S+ neo-backups$/);
		expect(first.fingerprint).toMatch(/^SHA256:/);
		// the line on the server is restricted: neo's key runs commands, it forwards nothing and gets no terminal
		expect(first.command).toContain(`echo 'restrict ${first.publicKey}'`);
		expect(first.command).toContain(">> ~/.ssh/authorized_keys");
		expect(t.servers.publicKey()).toEqual(first);
		expect(JSON.stringify(first)).not.toContain("PRIVATE");
	});

	test("the private half is sealed in the vault, not in a column", () => {
		t.servers.publicKey();
		expect(t.rig.h.secrets.has("backup-servers/ssh-key")).toBe(true);
		const rows = t.rig.h.db.$client
			.prepare("select * from backup_server")
			.all();
		expect(JSON.stringify(rows)).not.toContain("OPENSSH PRIVATE KEY");
	});

	test("with the key vault off the sheet is told so and no key is made", () => {
		const off = new BackupKeys(new SecretStore(openDb(":memory:"), undefined));
		expect(off.available).toBe(false);
		expect(() => off.ensure()).toThrowError(/neo secrets init/);
		expect(() => off.privateKey()).toThrowError(/neo secrets init/);
		expect(off.peek()).toBeNull();
	});

	test("the vault of another install does not open it (sealed under its own name)", () => {
		t.servers.publicKey();
		const db = t.rig.h.db;
		const other = new SecretStore(db, randomBytes(32));
		expect(() => other.get("backup-servers/ssh-key")).toThrow();
		void runMigrations;
	});
});

describe("the test and the host key", () => {
	test("first look: the fingerprint is shown and nothing logs in until the owner trusts it", async () => {
		const result = await t.servers.test(draft);
		expect(result).toMatchObject({
			ok: false,
			reachable: true,
			authenticated: null,
			error: null,
			hostKey: { state: "new", stored: null },
		});
		expect(result.hostKey?.fingerprint).toBe((await offered()).fingerprint);
		expect(t.remote.connections).toHaveLength(0);
	});

	test("with the fingerprint the owner looked at: reachable, authenticated, system and rights", async () => {
		const key = await offered();
		const result = await t.servers.test({
			...draft,
			trustedFingerprint: key.fingerprint as never,
		});
		expect(result).toMatchObject({
			ok: true,
			reachable: true,
			authenticated: true,
			system: "Debian GNU/Linux 12 (bookworm)",
			rights: { rsync: true, docker: true, sudo: true, root: false },
			error: null,
			hostKey: { state: "trusted", fingerprint: key.fingerprint },
		});
		// the key reached the driver, but nothing in the answer carries it
		expect(t.remote.connections[0]?.privateKey).toContain("PRIVATE KEY");
		expect(JSON.stringify(result)).not.toContain("PRIVATE");
	});

	test("a fingerprint the server does not offer is refused: it changed since the owner looked", async () => {
		const result = await t.servers.test({
			...draft,
			trustedFingerprint: `SHA256:${"A".repeat(43)}` as never,
		});
		expect(result).toMatchObject({ ok: false, error: KEY_MOVED });
		expect(t.remote.connections).toHaveLength(0);
	});

	test("a refused key says Permission denied (publickey) and what to do", async () => {
		t.remote.failAuth = true;
		const key = await offered();
		const result = await t.servers.test({
			...draft,
			trustedFingerprint: key.fingerprint as never,
		});
		expect(result).toMatchObject({
			ok: false,
			reachable: true,
			authenticated: false,
		});
		expect(result.error).toContain("Permission denied (publickey)");
		expect(result.error).toContain("authorized_keys");
	});

	test("an address that does not answer is told as unreachable", async () => {
		const result = await t.servers.test({
			...draft,
			address: "unreachable.example.org",
		});
		expect(result).toMatchObject({
			ok: false,
			reachable: false,
			hostKey: null,
		});
		expect(result.error).toContain("did not offer an ssh host key");
	});

	test("a server without rsync does not pass: it is required", async () => {
		t.remote.facts = {
			system: "Alpine",
			rights: {
				rsync: false,
				docker: false,
				dockerSudo: false,
				root: true,
				sudo: false,
			},
		};
		const key = await offered();
		const result = await t.servers.test({
			...draft,
			trustedFingerprint: key.fingerprint as never,
		});
		expect(result.ok).toBe(false);
		expect(result.authenticated).toBe(true);
		expect(result.error).toContain("rsync is not installed on the server");
	});

	test("a saved server is tested with its stored key; a changed key is refused and nobody logs in", async () => {
		const { id } = await t.addServer();
		expect((await t.servers.test({ id: id as never })).ok).toBe(true);
		const before = t.remote.connections.length;
		t.remote.rotateHostKey("example.org");
		const result = await t.servers.test({ id: id as never });
		expect(result).toMatchObject({
			ok: false,
			reachable: true,
			error: CHANGED_KEY,
			hostKey: { state: "changed" },
		});
		expect(result.hostKey?.stored).toBe(
			(await t.servers.find(id))?.hostKey?.fingerprint,
		);
		expect(result.hostKey?.fingerprint).not.toBe(result.hostKey?.stored);
		expect(t.remote.connections).toHaveLength(before);
		expect(CHANGED_KEY).toContain("its host key changed");
		expect(t.servers.get(id).lastTest).toMatchObject({
			ok: false,
			error: CHANGED_KEY,
		});
	});

	test("replacing the key needs the fingerprint the owner looked at, then the server works again", async () => {
		const { id } = await t.addServer();
		t.remote.rotateHostKey("example.org");
		await expect(
			t.servers.trustHostKey(id, `SHA256:${"B".repeat(43)}`),
		).rejects.toMatchObject({ code: "CONFLICT", message: KEY_MOVED });
		const fresh = await offered();
		const view = await t.servers.trustHostKey(id, fresh.fingerprint);
		expect(view.hostKey?.fingerprint).toBe(fresh.fingerprint);
		expect((await t.servers.test({ id: id as never })).ok).toBe(true);
	});

	test("the real ssh refusing a changed key is told the same way", async () => {
		const { id } = await t.addServer();
		const real = t.remote.test.bind(t.remote);
		t.remote.test = async (conn, signal) => {
			const { RemoteError } = await import("@neo/host");
			void real;
			void signal;
			void conn;
			throw new RemoteError("host-key-changed", "its host key changed");
		};
		const result = await t.servers.test({ id: id as never });
		expect(result.error).toBe(CHANGED_KEY);
	});
});

describe("adding, changing and removing a server", () => {
	test("add needs the trusted key; the server, its folders and its project become items of the group", async () => {
		const key = await offered();
		await expect(
			t.servers.add({
				name: "x",
				...draft,
				trustedFingerprint: `SHA256:${"C".repeat(43)}`,
				projects: [],
				backupNow: false,
			} as never),
		).rejects.toMatchObject({ message: KEY_MOVED });
		const done = await t.servers.add({
			name: "example-server",
			...draft,
			trustedFingerprint: key.fingerprint,
			folders: { paths: ["/data/coolify", "/etc/caddy"], excludes: ["*.tmp"] },
			projects: [{ ...PROJECT_CONFIG, dumps: [] }],
			backupNow: false,
		} as never);
		expect(done.server).toMatchObject({
			name: "example-server",
			hostKey: { fingerprint: key.fingerprint },
			rights: { rsync: true },
			system: "Debian GNU/Linux 12 (bookworm)",
		});
		const views = t.items
			.list()
			.filter((i) => i.group === `server:${done.server.id}`);
		expect(views.map((v) => [v.kind, v.name]).sort()).toEqual([
			["server-folders", "example-server › Folders"],
			["server-project", "example-server › authentik"],
		]);
		expect(views.every((v) => v.state === "never" && v.enabled)).toBe(true);
		expect(
			await t.items.getConfig(
				done.server.items.find((i) => i.endsWith("-folders")) as string,
			),
		).toEqual({
			kind: "server-folders",
			paths: ["/data/coolify", "/etc/caddy"],
			excludes: ["*.tmp"],
		});
	});

	test("a name is taken once, whatever its case", async () => {
		await t.addServer();
		const key = await offered();
		await expect(
			t.servers.add({
				name: "EXAMPLE-server",
				...draft,
				trustedFingerprint: key.fingerprint,
				projects: [],
				backupNow: false,
			} as never),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});

	test("a database that is not one is refused, and nothing of the server is left behind", async () => {
		const key = await offered();
		await expect(
			t.servers.add({
				name: "example-server",
				...draft,
				trustedFingerprint: key.fingerprint,
				folders: { paths: ["/data"], excludes: [] },
				projects: [
					{
						...PROJECT_CONFIG,
						dumps: [{ service: "server", engine: "postgres", enabled: true }],
					},
				],
				backupNow: false,
			} as never),
		).rejects.toMatchObject({ code: "INVALID" });
		expect((await t.servers.list()).servers).toHaveLength(0);
		expect(
			t.items.list().filter((i) => i.kind.startsWith("server-")),
		).toHaveLength(0);
	});

	test("a database the server shows can be switched on, with the engine detection found", async () => {
		const { items } = await t.addServer({
			projects: [
				{
					...PROJECT_CONFIG,
					dumps: [{ service: "db", engine: "mysql", enabled: true }],
				},
			] as never,
		});
		const project = items.find((i) => i.includes("-p")) as string;
		const config = await t.items.getConfig(project);
		expect(config).toMatchObject({
			kind: "server-project",
			dumps: [
				{ service: "db", engine: "postgres", enabled: true, running: true },
			],
		});
	});

	test("the projects of the server are listed with volumes, bind mounts and the database found", async () => {
		const key = await offered();
		const list = await t.servers.projects({
			...draft,
			trustedFingerprint: key.fingerprint as never,
		});
		// the fake server also runs Coolify and one app it deployed
		expect(list.map((p) => p.project)).toEqual([
			"authentik",
			"coolify",
			"m7x2r5vbt9d3f6h1j4n8p0qz",
		]);
		expect(list[0]).toMatchObject({
			project: "authentik",
			workingDir: "/opt/authentik",
			volumes: [{ name: "authentik_db" }],
			bindMounts: [{ source: "/srv/media" }],
			databases: [{ service: "db", engine: "postgres" }],
			coolify: null,
			coolifyItself: false,
		});
		expect(list[1]).toMatchObject({ coolify: null, coolifyItself: true });
		expect(list[2]).toMatchObject({
			coolify: { resource: "blog", project: "home", environment: "production" },
			coolifyItself: false,
		});
		await expect(t.servers.projects(draft)).rejects.toMatchObject({
			code: "CONFLICT",
		});
	});

	test("the folder browser starts in the home folder, goes up to /, and greys what cannot be read", async () => {
		const key = await offered();
		const ref = { ...draft, trustedFingerprint: key.fingerprint as never };
		const home = await t.servers.browse(ref, undefined);
		expect(home.path).toBe("/home/backup");
		expect(home.folders.map((f) => f.name)).toContain("documents");
		const root = await t.servers.browse(ref, "/");
		expect(root.parent).toBeNull();
		expect(root.folders.find((f) => f.name === "root")?.readable).toBe(false);
		expect(root.folders.find((f) => f.name === "etc")?.readable).toBe(true);
	});

	test("changing the name renames the items; a new address needs its host key", async () => {
		const { id, items } = await t.addServer({
			folders: { paths: ["/data"], excludes: [] },
		});
		await t.servers.update({ id, name: "renamed" });
		expect(t.items.list().find((i) => i.id === items[0])?.name).toBe(
			"renamed › Folders",
		);
		await expect(
			t.servers.update({ id, address: "other.example.org" }),
		).rejects.toMatchObject({ code: "INVALID" });
		const key = (await t.remote.scanHostKeys("other.example.org", 22))[0];
		const view = await t.servers.update({
			id,
			address: "other.example.org",
			trustedFingerprint: key?.fingerprint,
		});
		expect(view).toMatchObject({ address: "other.example.org", rights: null });
		expect(view.hostKey?.fingerprint).toBe(key?.fingerprint);
	});

	test("remove needs the server's name; its items are switched off and keep their backups, the host key goes", async () => {
		const { id, items } = await t.addServer({
			folders: { paths: ["/data/coolify"], excludes: [] },
		});
		const folders = items[0] as string;
		await t.backup(folders);
		expect(t.rig.restic.repo?.snapshots).toHaveLength(1);
		expect(() => t.servers.remove(id, "nope")).toThrowError(/Type the name/);
		t.servers.remove(id, "example-server");
		expect(t.servers.find(id)).toBeUndefined();
		const view = t.items.get(folders);
		expect(view.enabled).toBe(false);
		// its backups stay in the repository until retention removes them
		expect(t.rig.restic.repo?.snapshots).toHaveLength(1);
		expect(
			t.rig.h.db.$client
				.prepare("select count(*) from backup_server")
				.pluck()
				.get(),
		).toBe(0);
		// nothing can run against a server that is not there
		await expect(t.items.runNow(folders)).rejects.toThrow(/removed/);
		await expect(t.items.setEnabled(folders, true)).rejects.toThrow(/removed/);
		const points = await t.items.points(folders);
		expect(points).toHaveLength(1);
		await expect(
			t.items.restore({
				itemId: folders,
				pointId: points[0]?.pointId as string,
				what: { kind: "whole" },
				where: "copy",
			}),
		).rejects.toThrow(/removed/);
	});

	test("a server with a backup running cannot be removed", async () => {
		const { id, items } = await t.addServer({
			folders: { paths: ["/data/coolify"], excludes: [] },
		});
		await t.items.runNow(items[0] as string);
		expect(() => t.servers.remove(id, "example-server")).toThrowError(/busy/);
	});
});
