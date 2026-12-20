import { randomBytes } from "node:crypto";
import type { AptPackage } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { createVmStore, type VmCheckInput } from "./vm-store.js";

const pkg = (name: string): AptPackage => ({
	name,
	from: "1.0",
	to: "1.1",
	origin: "Debian-Security:13/stable-security",
	security: true,
	sizeBytes: 100,
	restarts: null,
});

function setup() {
	const db = openDb(":memory:");
	runMigrations(db);
	return { db, store: createVmStore(db) };
}

const row = (over: Partial<VmCheckInput> = {}): VmCheckInput => ({
	machineId: "11111111-1111-4111-8111-111111111111",
	collectedAt: 1000,
	dataAt: 1000,
	status: "ok",
	reason: null,
	osRelease: { ID: "debian", VERSION_ID: "13" },
	listsAgeMs: 5000,
	updates: [pkg("openssl")],
	rebootRequired: true,
	...over,
});

const opened: Array<{ $client: { close(): void } }> = [];
afterEach(() => {
	for (const db of opened.splice(0)) db.$client.close();
});
function fresh() {
	const s = setup();
	opened.push(s.db);
	return s.store;
}

describe("vm store", () => {
	test("round trip, with the dpkg status gzipped in the database", () => {
		const s = setup();
		opened.push(s.db);
		const status = Buffer.from(
			"Package: a\nStatus: install ok installed\n\n".repeat(500),
		);
		s.store.put(row({ dpkgStatus: status }));
		const got = s.store.get(row().machineId);
		expect(got).toEqual(row({ dpkgStatus: undefined }));
		expect(s.store.dpkgStatus(row().machineId)?.equals(status)).toBe(true);
		const stored = s.db.$client
			.prepare("select length(dpkg_status) from maint_vm_check")
			.pluck()
			.get() as number;
		expect(stored).toBeLessThan(status.length / 10);
		expect(s.store.list()).toHaveLength(1);
	});

	test("incompressible data survives too", () => {
		const store = fresh();
		const data = randomBytes(100_000);
		store.put(row({ dpkgStatus: data }));
		expect(store.dpkgStatus(row().machineId)?.equals(data)).toBe(true);
	});

	test("put replaces the row; an undefined dpkg status keeps the old one, null clears it", () => {
		const store = fresh();
		store.put(row({ dpkgStatus: Buffer.from("old") }));
		store.put(row({ collectedAt: 2000, updates: [] }));
		expect(store.get(row().machineId)?.collectedAt).toBe(2000);
		expect(store.get(row().machineId)?.updates).toEqual([]);
		expect(store.dpkgStatus(row().machineId)?.toString()).toBe("old");
		store.put(row({ dpkgStatus: null }));
		expect(store.dpkgStatus(row().machineId)).toBeNull();
	});

	test("a failed attempt keeps the earlier updates, os-release and dpkg status", () => {
		const store = fresh();
		store.put(row({ dpkgStatus: Buffer.from("status") }));
		store.fail(row().machineId, "ssh timeout", 5000);
		const got = store.get(row().machineId);
		expect(got).toMatchObject({
			status: "failed",
			reason: "ssh timeout",
			collectedAt: 5000,
			dataAt: 1000,
			updates: [pkg("openssl")],
			osRelease: { ID: "debian", VERSION_ID: "13" },
			rebootRequired: true,
		});
		expect(store.dpkgStatus(row().machineId)?.toString()).toBe("status");
	});

	test("a failed attempt without an earlier row makes an empty one", () => {
		const store = fresh();
		store.fail("m2", "no route", 7);
		expect(store.get("m2")).toMatchObject({
			status: "failed",
			updates: [],
			osRelease: null,
			collectedAt: 7,
			dataAt: null,
		});
	});

	test("delete removes the row and its dpkg status", () => {
		const store = fresh();
		store.put(row({ dpkgStatus: Buffer.from("x") }));
		store.delete(row().machineId);
		expect(store.get(row().machineId)).toBeNull();
		expect(store.dpkgStatus(row().machineId)).toBeNull();
		store.delete("never-there");
	});

	test("get of an unknown machine is null", () => {
		expect(fresh().get("nope")).toBeNull();
	});
});
