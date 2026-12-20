import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { type InstallInput, stackItemId } from "@neo/shared";
import { afterEach, describe, expect, test, vi } from "vitest";
import { type ItemsRig, itemsRig } from "../backups/items/test-support.js";
import type { Context } from "../context.js";
import { appRouter } from "../routers/index.js";
import { opId, waitFor } from "../stacks/test-support.js";
import { checkoutIcons, fetchCoolify } from "./fetch.js";
import { CatalogService } from "./service.js";

// The install with the real backup services (the other install tests give a stand-in for them, which hid that a stack that is
// made but not deployed yet is no backup item: the install ended with "Not installed: No such backup item").

let t: ItemsRig;
let catalog: CatalogService;
let srv: string;

async function start(repository: boolean): Promise<void> {
	t = await itemsRig({ repository });
	const h = t.rig.h;
	srv = join(h.dirs.base, "srv");
	mkdirSync(srv);
	const source = { dir: "", mock: true };
	catalog = new CatalogService({
		db: h.db,
		clock: () => h.now.value,
		fetch: () =>
			fetchCoolify({
				...source,
				exec: async () => {
					throw new Error("no git in a test");
				},
			}),
		icon: checkoutIcons(source),
		validate: (input, o) => h.service.validate(input, o),
		onError: () => {},
	});
	await catalog.refresh();
}
afterEach(async () => {
	await catalog.stop();
	await t.close();
});

const context = (): Context =>
	({
		session: { id: "s1", ownerId: "owner" },
		ip: "127.0.0.1",
		peer: "127.0.0.1",
		network: "lan",
		services: {
			catalog,
			stacks: t.rig.h.service,
			jobs: t.rig.h.jobs,
			apiTokens: { isActive: () => true },
			dockerBackups: t.rig.service,
			backupItems: t.items,
		},
		deps: {
			db: t.rig.h.db,
			clock: () => t.rig.h.now.value,
			host: t.rig.h.host,
			auth: { isActive: () => true, anyLive: () => true },
			catalog: { localRoot: srv },
			stacks: { lanIp: "192.168.1.50" },
		},
		csrf: { valid: () => true },
		csrfHeader: "csrf",
		refusal: () => undefined,
	}) as unknown as Context;

const input = (over: Partial<InstallInput> = {}): InstallInput => ({
	opId: opId(),
	key: "coolify.demo-gallery",
	name: "gallery",
	values: {
		ADMIN_EMAIL: "owner@example.org",
		TITLE: "typed-by-the-owner-7f3a",
	},
	folders: [],
	addresses: [],
	primary: null,
	acknowledge: [],
	backup: true,
	...over,
});

async function installed(over: Partial<InstallInput>) {
	const result = await appRouter
		.createCaller(context())
		.catalog.install(input(over));
	await t.rig.h.jobs.ended(result.jobId);
	await waitFor(
		() => !t.rig.h.service.busyByName().has(result.name),
		"the stack to be idle",
	);
	const row = t.rig.h.service.store.byName(result.name);
	if (!row) throw new Error("the stack is gone");
	return { id: stackItemId(row.id), result };
}

describe("an install with the backup services of the box", () => {
	test("with the backup switch on, the new stack is an item that is on once it is deployed", async () => {
		await start(true);
		const { id, result } = await installed({ backup: true });
		expect(t.rig.h.jobs.get(result.jobId)?.state).toBe("succeeded");
		expect(t.items.get(id)).toMatchObject({ kind: "stack", enabled: true });
	});

	test("with the backup switch off, it is an item that is off", async () => {
		await start(true);
		// the Docker schedule would back it up otherwise
		await t.rig.service.update({
			enabled: true,
			schedule: { enabled: true, at: "02:30", days: [] },
		});
		const { id } = await installed({ backup: false });
		expect(t.items.get(id)).toMatchObject({ kind: "stack", enabled: false });
	});

	test("without a repository there is nothing to switch on, and the install still succeeds", async () => {
		await start(false);
		const { id, result } = await installed({ backup: true });
		expect(t.rig.h.jobs.get(result.jobId)?.state).toBe("succeeded");
		expect(t.items.get(id)).toMatchObject({ kind: "stack", enabled: false });
	});
});

describe("a failed install", () => {
	test("takes the stack's backup switch away with the stack", async () => {
		await start(true);
		vi.spyOn(t.rig.h.service, "deploy").mockRejectedValueOnce(
			new Error("boom"),
		);
		await expect(
			appRouter
				.createCaller(context())
				.catalog.install(input({ backup: true })),
		).rejects.toThrow();
		expect(t.rig.h.service.store.byName("gallery")).toBeNull();
		const rows = t.rig.h.db.$client
			.prepare("select count(*) as n from backup_item where kind = 'stack'")
			.get() as { n: number };
		expect(rows.n).toBe(0);
		// the same name installs again
		const { id } = await installed({ backup: true });
		expect(t.items.get(id)).toMatchObject({ enabled: true });
	});
});
