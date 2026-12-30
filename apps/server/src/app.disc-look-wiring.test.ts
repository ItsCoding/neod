import { createHost } from "@neo/host";
import { afterEach, expect, test, vi } from "vitest";
import { createApp } from "./app.js";
import { createAuth } from "./auth/sessions.js";
import { runMigrations } from "./db/migrate.js";
import { openDb } from "./db/open.js";
import type { NasService } from "./iso/nas.js";

// Wiring: the look at the discs of a machine that starts knows from the server whether the share is silent.

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

test("the machine driver is told how to ask whether the share of the ISO folder answers", async () => {
	const db = openDb(":memory:");
	runMigrations(db);
	const host = createHost({ NEO_HOST: "mock" });
	const told = vi.spyOn(host.vm, "onDiscLook");
	let silent = true;
	const app = await createApp({
		db,
		auth: createAuth(db, { now: () => Date.now() }),
		host,
		clock: () => Date.now(),
		config: {
			origins: ["https://neo.test"],
			features: ["machines", "machines.iso-nas"],
			version: "9.9.9",
			cookieSecure: "false",
		},
		services: {
			nas: {
				unavailable: async () => silent,
				start: async () => {},
				stop: async () => {},
			} as unknown as NasService,
		},
	});
	cleanup.push(async () => {
		await app.close();
		db.$client.close();
	});
	const hooks = told.mock.calls.at(-1)?.[0];
	expect(await hooks?.shareSilent?.()).toBe(true);
	silent = false;
	expect(await hooks?.shareSilent?.()).toBe(false);
	expect(hooks?.log).toBeTypeOf("function");
});
