import { vmSudoersSnippet } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { AutoUpdateService } from "../autoupdate/service.js";
import { AutoUpdateStore } from "../autoupdate/store.js";
import { vmAutoPrecondition } from "../autoupdate/vm-sudo.js";
import type { Context } from "../context.js";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { appRouter } from "./index.js";

let db: Db;
let features: string[] = ["updates"];
let withService = true;
let backups:
	| {
			ready(): { ok: true } | { ok: false; reason: string };
			mountsOf(stack: string): Promise<
				{
					id: string;
					label: string;
					backupable: boolean;
					inSelection: boolean;
				}[]
			>;
	  }
	| undefined;
let inventory: {
	kind: "stack" | "host" | "vm";
	ref: string;
	name: string;
	git: boolean;
	waiting: number;
}[] = [];
let inventoryCalls = 0;
let vmChecks: string[] = [];
const NOW = 1_800_000_000_000;

beforeEach(() => {
	inventoryCalls = 0;
	vmChecks = [];
	features = ["updates"];
	withService = true;
	backups = undefined;
	inventory = [
		{ kind: "stack", ref: "s1", name: "web", git: false, waiting: 0 },
	];
	db = openDb(":memory:");
	runMigrations(db);
});
afterEach(() => db.$client.close());

const ctx = (): Context => {
	const service = new AutoUpdateService({
		store: new AutoUpdateStore(db, () => NOW),
		jobs: {
			start: async () => ({ id: "job000000001" }),
			get: () => null,
		},
		clock: () => NOW,
		zone: () => "UTC",
		inventory: async () => {
			inventoryCalls++;
			return inventory;
		},
		audit: (actor, action, target) =>
			db.$client
				.prepare(
					"insert into audit (ts, actor, action, target) values (?, ?, ?, ?)",
				)
				.run(NOW, actor ?? null, action, target),
		onError: () => {},
		vm: {
			user: (ref) => (ref === "m1" ? "neo" : null),
			check: async (ref) => {
				vmChecks.push(ref);
				return {
					ok: true,
					detail: "sudo accepts all 4 command lines",
					missing: [],
				};
			},
		},
	});
	service.registerPipeline("stack", async () => ({
		outcome: "nothing",
		summary: "",
	}));
	service.registerPipeline(
		"vm",
		async () => ({ outcome: "nothing", summary: "" }),
		{ autoPrecondition: vmAutoPrecondition },
	);
	return {
		session: { id: "s1", ownerId: "owner" },
		ip: "127.0.0.1",
		network: "lan",
		services: {
			autoUpdate: withService ? service : undefined,
			dockerBackups: backups,
		},
		deps: {
			db,
			clock: () => NOW,
			config: { features },
			auth: {
				isActive: () => true,
			},
		},
		csrf: { valid: () => true },
		csrfHeader: "csrf",
	} as unknown as Context;
};
const caller = () => appRouter.createCaller(ctx());
const audits = () =>
	(
		db.$client.prepare("select action, target from audit").all() as {
			action: string;
			target: string;
		}[]
	).map((a) => `${a.action} ${a.target}`);

describe("autoUpdate router", () => {
	test("items and defaults work with a normal session", async () => {
		const c = caller();
		const view = await c.autoUpdate.items();
		expect(view.items.map((i) => i.name)).toEqual(["web"]);
		expect((await c.autoUpdate.defaults()).mode).toBe("notify");
		expect(await c.autoUpdate.runs({ limit: 5 })).toEqual([]);
	});

	test("writes are validated and audited", async () => {
		const c = caller();
		const { defaults, items } = await c.autoUpdate.items();
		const itemId = items[0]?.id as string;
		const next = await c.autoUpdate.setDefaults({
			...defaults,
			allowRestart: true,
		});
		expect(next.allowRestart).toBe(true);
		const item = await c.autoUpdate.setItem({
			itemId,
			overrides: { mode: "auto" },
		});
		expect(item.effective.mode).toBe("auto");
		await c.autoUpdate.releaseHold({ itemId });
		expect(audits()).toEqual([
			"autoupdate.defaults defaults",
			"autoupdate.item auto mode web",
			"autoupdate.release web",
		]);
		await expect(
			c.autoUpdate.setItem({ itemId, overrides: { hostScope: "all" } }),
		).rejects.toThrow();
		await expect(
			c.autoUpdate.setDefaults({
				...defaults,
				windowMinutes: 10,
			}),
		).rejects.toThrow();
	});

	describe("mounts", () => {
		const mount = {
			id: "volume:data",
			label: "data",
			backupable: true,
			inSelection: true,
		};
		const bind = {
			id: "bind:/srv/media",
			label: "/srv/media",
			backupable: false,
			inSelection: false,
		};

		test("a stack item lists what a backup can cover, and whether a backup could start", async () => {
			const asked: string[] = [];
			backups = {
				ready: () => ({ ok: true }),
				mountsOf: async (name: string) => {
					asked.push(name);
					return [mount, bind];
				},
			}; // a read needs no recent login
			const c = caller();
			const itemId = (await c.autoUpdate.items()).items[0]?.id as string;
			const view = await c.autoUpdate.mounts({ itemId });
			expect(asked).toEqual(["web"]);
			expect(view).toEqual({
				backup: { ok: true },
				mounts: [mount, bind],
			});
		});

		test("an unnamed volume is listed by its place; the names Docker gave it stay on the server", async () => {
			const unnamed = {
				id: "volume:unnamed-0123456789abcdef",
				label: "web · /data",
				backupable: true,
				inSelection: true,
			};
			backups = {
				ready: () => ({ ok: true }),
				mountsOf: async () => [{ ...unnamed, volumes: ["a".repeat(64)] }],
			};
			const c = caller();
			const itemId = (await c.autoUpdate.items()).items[0]?.id as string;
			expect((await c.autoUpdate.mounts({ itemId })).mounts).toEqual([unnamed]);
		});

		test("a backup that could not start says why, and the mounts are still listed", async () => {
			backups = {
				ready: () => ({ ok: false, reason: "No backup target is set up" }),
				mountsOf: async () => [mount],
			};
			const c = caller();
			const itemId = (await c.autoUpdate.items()).items[0]?.id as string;
			expect(await c.autoUpdate.mounts({ itemId })).toEqual({
				backup: { ok: false, reason: "No backup target is set up" },
				mounts: [mount],
			});
		});

		test("without Docker backups the list is empty and says so", async () => {
			backups = undefined;
			const c = caller();
			const itemId = (await c.autoUpdate.items()).items[0]?.id as string;
			expect(await c.autoUpdate.mounts({ itemId })).toEqual({
				backup: {
					ok: false,
					reason: "Docker backups are not enabled on this host",
				},
				mounts: [],
			});
		});

		test("it reads the stored item and does not run an inventory sync for one lookup (review-4 M-6)", async () => {
			backups = {
				ready: () => ({ ok: true }),
				mountsOf: async () => [mount],
			};
			const c = caller();
			const itemId = (await c.autoUpdate.items()).items[0]?.id as string;
			const before = inventoryCalls;
			expect(before).toBeGreaterThan(0);
			await c.autoUpdate.mounts({ itemId });
			expect(inventoryCalls).toBe(before);
		});

		test("an item that is not a stack has no mounts, and an unknown item is NOT_FOUND", async () => {
			backups = {
				ready: () => ({ ok: true }),
				mountsOf: async () => [mount],
			};
			inventory = [
				{ kind: "host", ref: "host", name: "host", git: false, waiting: 0 },
			];
			const c = caller();
			const itemId = (await c.autoUpdate.items()).items[0]?.id as string;
			expect(await c.autoUpdate.mounts({ itemId })).toEqual({
				backup: { ok: true },
				mounts: [],
			});
			await expect(
				c.autoUpdate.mounts({
					itemId: "00000000-0000-4000-8000-000000000000",
				}),
			).rejects.toMatchObject({ message: "No such item" });
		});
	});

	describe("the VM sudo card", () => {
		beforeEach(() => {
			inventory = [
				{ kind: "vm", ref: "m1", name: "debian", git: false, waiting: 2 },
			];
		});
		const vmId = async (c: ReturnType<typeof caller>) =>
			(await c.autoUpdate.items()).items[0]?.id as string;

		test("vmSudo is a read: the account, the snippet for it and no check yet, with a normal session", async () => {
			const c = caller();
			const info = await c.autoUpdate.vmSudo({ itemId: await vmId(c) });
			expect(info.user).toBe("neo");
			expect(info.snippet).toBe(vmSudoersSnippet("neo"));
			expect(info.check).toBeNull();
		});

		test("checkVmSudo runs the check, stores it and audits it", async () => {
			const c = caller();
			const itemId = await vmId(c);
			expect(vmChecks).toEqual([]);
			const result = await c.autoUpdate.checkVmSudo({ itemId });
			expect(result).toEqual({
				ok: true,
				detail: "sudo accepts all 4 command lines",
				missing: [],
			});
			expect(vmChecks).toEqual(["m1"]);
			expect(audits()).toEqual(["autoupdate.vm-sudo-check ok debian"]);
			expect((await c.autoUpdate.vmSudo({ itemId })).check).toMatchObject({
				ok: true,
			});
			// and now auto is allowed for the item
			const item = await c.autoUpdate.setItem({
				itemId,
				overrides: { mode: "auto" },
			});
			expect(item.effective.mode).toBe("auto");
		});

		test("both are refused for an item that is not a VM, and an unknown item is NOT_FOUND", async () => {
			inventory = [
				{ kind: "stack", ref: "s1", name: "web", git: false, waiting: 0 },
			];
			const c = caller();
			const itemId = await vmId(c);
			await expect(c.autoUpdate.vmSudo({ itemId })).rejects.toMatchObject({
				code: "BAD_REQUEST",
			});
			await expect(c.autoUpdate.checkVmSudo({ itemId })).rejects.toMatchObject({
				code: "BAD_REQUEST",
			});
			await expect(
				c.autoUpdate.vmSudo({
					itemId: "33333333-3333-4333-8333-333333333333",
				}),
			).rejects.toMatchObject({ message: "No such item" });
		});
	});

	test("it is unavailable without the service or the feature", async () => {
		withService = false;
		await expect(caller().autoUpdate.items()).rejects.toMatchObject({
			message: "Auto-update is not enabled",
		});
		withService = true;
		features = [];
		await expect(caller().autoUpdate.items()).rejects.toMatchObject({
			message: "This feature is not enabled",
		});
	});
});
