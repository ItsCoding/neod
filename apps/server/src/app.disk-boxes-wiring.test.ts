import { createHost } from "@neo/host";
import type { DiskNode, FeatureId } from "@neo/shared";
import { afterEach, expect, test } from "vitest";
import { knownDevice, sessionCookieOf } from "../test/signin.js";
import { createApp } from "./app.js";
import { createAuth } from "./auth/sessions.js";
import { issueSetupToken } from "./auth/setup-token.js";
import { BoxStore } from "./boxes/store.js";
import { runMigrations } from "./db/migrate.js";
import { openDb } from "./db/open.js";
import { DiskStore } from "./disk/store.js";

// The Disk app of a second box inside the real app on the mock host, right after a start.

const ORIGIN = "https://neo.test";
const PASSWORD = "correct horse battery";
const BOX = "box-0a1b2c3d";
const GIB = 2 ** 30;

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

const tree = (gib: number): DiskNode => ({
	name: "/",
	disk: gib * GIB,
	size: gib * GIB,
	dir: true,
	children: [{ name: "srv", disk: gib * GIB, size: gib * GIB, dir: true }],
});

test("what grew on a second box is on Home after a restart too, however fast this server's own disks are read", async () => {
	const db = openDb(":memory:");
	runMigrations(db);
	const now = Date.now();
	new BoxStore(db).insert({
		id: BOX,
		name: "garage",
		color: "teal",
		address: "192.168.1.9",
		port: 22,
		hostKey:
			"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOZ3jrOxVDTkqVNn2Zy5pcTrmWDtq1mDkXxlpX8kQ1Dp",
		machineId: "machine-of-box-2",
		createdAt: now,
	} as never);
	const store = new DiskStore(db, () => now);
	for (const gib of [2, 30]) {
		const id = store.begin(BOX, "/", "local", "nightly");
		await store.finish(id, {
			root: "/",
			fsType: "ext4",
			device: "",
			total: { disk: gib * GIB, size: gib * GIB },
			files: 0,
			dirs: 1,
			unreadable: 0,
			skipped: [],
			complete: true,
			tree: tree(gib),
		});
	}
	const host = createHost({ NEO_HOST: "mock" });
	const facts = await host.activity.facts();
	host.activity.facts = async () => facts;
	const auth = createAuth(db, { now: () => Date.now() });
	const features: FeatureId[] = ["settings", "activity"];
	const app = await createApp({
		db,
		auth,
		host,
		clock: () => Date.now(),
		dataKey: Buffer.alloc(32, 1),
		boxes: {
			release: "1.0.0",
			// the box is off
			transportFor: () => ({
				open: () => Promise.reject(new Error("off")),
				dispose: async () => {},
			}),
		} as never,
		config: {
			origins: [ORIGIN],
			features,
			version: "1",
			cookieSecure: "false",
		},
	});
	cleanup.push(async () => {
		await app.close();
		db.$client.close();
	});
	await auth.setupWithToken(issueSetupToken(db, now), PASSWORD);
	await app.ready();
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
	const titles = async () =>
		(await app.inject({ url: "/trpc/attention.list", headers: { cookie } }))
			.json()
			.result.data.map((item: { title: string }) => item.title);
	await expect
		.poll(titles, { timeout: 5_000 })
		.toContain("/srv on garage grew by 28.0 GiB");
});
