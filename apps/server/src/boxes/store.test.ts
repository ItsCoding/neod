import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { ADOPTION_KEPT_MS, BoxStore, type StoredBox } from "./store.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

function store(): BoxStore {
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	runMigrations(db);
	return new BoxStore(db);
}

const row = (n: number, extra: Partial<StoredBox> = {}): StoredBox => ({
	id: `box-0000000${n}`,
	name: `box-${n}`,
	color: "blue",
	address: `192.168.1.2${n}`,
	port: 22,
	hostKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample",
	machineId: String(n).repeat(32),
	mac: null,
	release: null,
	terminalEnabled: true,
	createdAt: n,
	lastSeenAt: null,
	...extra,
});

describe("boxes", () => {
	test("insert, read in the order they were added, update and delete", () => {
		const s = store();
		s.insert(row(2));
		s.insert(row(1));
		expect(s.list().map((b) => b.id)).toEqual(["box-00000001", "box-00000002"]);
		s.update("box-00000001", { name: "kitchen", mac: "02:00:00:00:00:01" });
		expect(s.get("box-00000001")).toMatchObject({
			name: "kitchen",
			mac: "02:00:00:00:00:01",
		});
		s.update("box-00000001", {});
		s.delete("box-00000001");
		expect(s.get("box-00000001")).toBeUndefined();
		expect(s.list()).toHaveLength(1);
	});

	test("finds a box by machine id", () => {
		const s = store();
		s.insert(row(1));
		expect(s.byMachineId("1".repeat(32))?.id).toBe("box-00000001");
		expect(s.byMachineId("2".repeat(32))).toBeUndefined();
	});

	test("a name is taken whatever its case, except by the box that holds it", () => {
		const s = store();
		s.insert(row(1, { name: "Box Two" }));
		expect(s.nameTaken("box two")).toBe(true);
		expect(s.nameTaken("BOX TWO", "box-00000001")).toBe(false);
		expect(s.nameTaken("box three")).toBe(false);
	});
});

describe("adoptions", () => {
	const offer = (id: string, expiresAt: number) => ({
		id,
		secretHash: "h".repeat(64),
		expiresAt,
		name: "box-2",
		color: "teal" as const,
		controlPublic: "ssh-ed25519 AAAA",
		terminalPublic: "ssh-ed25519 BBBB",
		releaseFile: "neo-1.0.0-linux-amd64.tar.gz",
		releaseSha256: "r".repeat(64),
		script: "#!/bin/bash\n",
		createdAt: 1,
	});

	test("starts waiting and follows its state", () => {
		const s = store();
		s.insertAdoption(offer("box-0000000a", 1000));
		expect(s.adoption("box-0000000a")).toMatchObject({
			state: "waiting",
			usedAt: null,
			failure: null,
		});
		s.setAdoption("box-0000000a", "failed", { failure: "no", usedAt: 5 });
		expect(s.adoption("box-0000000a")).toMatchObject({
			state: "failed",
			failure: "no",
			usedAt: 5,
		});
		s.setAdoption("box-0000000a", "done");
		expect(s.adoption("box-0000000a")).toMatchObject({
			state: "done",
			failure: "no",
		});
	});

	test("forgets what ran out long ago, and only that", () => {
		const s = store();
		s.insertAdoption(offer("box-00000001", 1000));
		s.insertAdoption(offer("box-00000002", 1000 + ADOPTION_KEPT_MS));
		expect(s.pruneAdoptions(1000 + ADOPTION_KEPT_MS + 1)).toEqual([
			"box-00000001",
		]);
		expect(s.adoptions().map((a) => a.id)).toEqual(["box-00000002"]);
	});
});

describe("what is read back", () => {
	test("a name or a colour no way in would take is not passed on", () => {
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		runMigrations(db);
		db.$client
			.prepare(
				"INSERT INTO box (id, name, color, address, port, host_key, machine_id, terminal_enabled, created_at) VALUES ('box-0000000a', 'a' || char(10) || 'b', 'url(x)', '192.168.1.20', 22, 'k', 'm', 1, 1)",
			)
			.run();
		const store = new BoxStore(db);
		for (const row of [
			store.list()[0],
			store.get("box-0000000a"),
			store.byMachineId("m"),
		])
			expect(row).toMatchObject({ name: "box-0000000a", color: "gray" });
	});
});
