import { createMockHelper } from "@neo/host";
import type { Machine } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { createUpdates } from "../updates/wiring.js";
import { thisBoxOnly } from "./this-box.js";

// What a host run (a reboot of this server, the safety snapshot of an update) may do to a machine: only machines of this server.

const machine = (name: string, box: string, state = "running"): Machine =>
	({ name, id: `id-${name}`, box, state }) as unknown as Machine;

const list = [
	machine("one", "local"),
	machine("two", "box-0000aaaa"),
	machine("three", "local", "stopped"),
	machine("four", "box-0000aaaa", "paused"),
];

describe("machines of another box are not touched by this server's own runs", () => {
	test("thisBoxOnly lists this server's machines and keeps power and loaded", async () => {
		const powered: string[] = [];
		const seen = thisBoxOnly({
			list: () => list,
			loaded: true,
			async power(name) {
				powered.push(name);
			},
		});
		expect(seen.list().map((m) => m.name)).toEqual(["one", "three"]);
		expect(seen.loaded).toBe(true);
		await seen.power?.("one", "start", "op");
		expect(powered).toEqual(["one"]);
	});

	test("the reboot impact names this server's running machines only", async () => {
		const updates = createUpdates({
			db: (() => {
				const db = openDb(":memory:");
				runMigrations(db);
				return db;
			})(),
			helper: createMockHelper(),
			clock: Date.now,
			machines: { list: () => list } as never,
			onError: () => {},
		});
		expect((await updates.apt.rebootImpact()).machines).toEqual(["one"]);
	});
});
