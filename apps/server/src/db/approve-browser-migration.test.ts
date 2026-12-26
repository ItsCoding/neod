import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, describe, expect, test } from "vitest";
import { readPolicy, writePolicy } from "../access/policy.js";
import { runMigrations } from "./migrate.js";
import { type Db, openDb } from "./open.js";

// Waiting browsers, who approved a device, the device of a push subscription, and devices switched on for the home network.
// Found by tag, so a renumber changes the file name and the journal only.
const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
const journal = JSON.parse(
	readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
) as { entries: { idx: number; tag: string; when: number }[] };
const { entries } = journal;
const at = entries.findIndex((e) => e.tag.endsWith("_approve_browser"));

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

/** A database as an install before this migration has it. */
function dbBefore() {
	const dir = mkdtempSync(join(tmpdir(), "neo-before-approve-"));
	cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
	const old = entries.slice(0, at);
	mkdirSync(join(dir, "meta"));
	writeFileSync(
		join(dir, "meta", "_journal.json"),
		JSON.stringify({ ...journal, entries: old }),
	);
	for (const e of old)
		copyFileSync(join(drizzleDir, `${e.tag}.sql`), join(dir, `${e.tag}.sql`));
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	migrate(db, { migrationsFolder: dir });
	return db;
}

const withOwner = (db: Db) => {
	db.$client.exec(
		"insert into owner (id, password_hash, created_at) values ('owner', 'x', 1)",
	);
	return db;
};

const rule = (newDevices: string) => ({
	allowed: true,
	newDevices,
	idleMinutes: null,
	maxHours: 100,
	passkeyOnly: false,
});

/** A saved policy as the table holds it; `signin` undefined is one saved before sign-in rules existed. */
const save = (db: Db, signin: unknown) =>
	db.$client
		.prepare(
			"insert into setting (key, value, updated_at) values ('access.policy', ?, 1)",
		)
		.run(JSON.stringify({ levels: {}, extraLan: [], signin }));

const saved = (db: Db) =>
	JSON.parse(
		(
			db.$client
				.prepare("select value from setting where key = 'access.policy'")
				.get() as { value: string }
		).value,
	).signin;

const note = (db: Db) =>
	db.$client
		.prepare("select value from setting where key = 'signin.devicesNote'")
		.get();

describe("migration approve_browser", () => {
	test("is in the journal after what was there, and every `when` is greater than the one before", () => {
		expect(at).toBeGreaterThan(
			entries.findIndex((e) => e.tag === "0144_note_mentions"),
		);
		for (let i = 1; i < entries.length; i += 1)
			expect(entries[i]?.when).toBeGreaterThan(entries[i - 1]?.when ?? 0);
		// after the last step of the milestone before it
		expect(entries[at]?.when).toBeGreaterThan(1_793_500_158_000);
	});

	test("adds the waiting browsers, the approving device and the device of a push subscription; a second run changes nothing", () => {
		const db = dbBefore();
		runMigrations(db);
		runMigrations(db);
		const columns = (table: string) =>
			(db.$client.pragma(`table_info(${table})`) as { name: string }[]).map(
				(c) => c.name,
			);
		expect(columns("login_request")).toEqual(
			expect.arrayContaining([
				"id",
				"code",
				"state",
				"wrong_codes",
				"taken_at",
			]),
		);
		expect(columns("login_device")).toContain("approved_by");
		expect(columns("push_subscription")).toContain("device_id");
	});

	test("a code of a browser that waited is not kept", () => {
		const db = dbBefore();
		db.$client.exec(
			"insert into login_approval_mark (id, code) values (1, 'abc234')",
		);
		db.$client.exec(
			"insert into login_approval (id, challenge_hash, ip_hash, device_name, network, via, created_at, expires_at) values (1, 'h', 'h', 'Browser', 'lan', 'button', 1, 2)",
		);
		runMigrations(db);
		for (const table of ["login_approval", "login_approval_mark"])
			expect(db.$client.prepare(`select * from ${table}`).all()).toEqual([]);
	});

	test("a home network saved as button or command gains the devices, the other networks stay, and the note is due", () => {
		const db = withOwner(dbBefore());
		save(db, {
			lan: rule("button"),
			tailscale: rule("button"),
			internet: rule("cli"),
		});
		runMigrations(db);
		expect(saved(db)).toMatchObject({
			lan: { newDevices: "device-button", maxHours: 100 },
			tailscale: { newDevices: "button" },
			internet: { newDevices: "cli" },
		});
		expect(note(db)).toBeDefined();
	});

	test("a home network saved as command only stays, and nothing is announced", () => {
		const db = withOwner(dbBefore());
		save(db, {
			lan: rule("cli"),
			tailscale: rule("cli"),
			internet: rule("none"),
		});
		runMigrations(db);
		expect(saved(db).lan.newDevices).toBe("cli");
		expect(readPolicy(db).signin.lan.newDevices).toBe("cli");
		expect(note(db)).toBeUndefined();
	});

	test.each([
		["never saved a policy", undefined],
		["saved one without sign-in rules", null],
	])(
		"an owner who %s gets the devices at home, with the note",
		(_name, how) => {
			const db = withOwner(dbBefore());
			if (how === null) save(db, undefined);
			runMigrations(db);
			expect(readPolicy(db).signin.lan.newDevices).toBe("device-button");
			expect(note(db)).toBeDefined();
		},
	);

	test("a fresh install has nothing to announce", () => {
		const db = dbBefore();
		runMigrations(db);
		expect(note(db)).toBeUndefined();
	});

	test("a stored value that is not JSON does not stop the update", () => {
		const db = withOwner(dbBefore());
		db.$client.exec(
			"insert into setting (key, value, updated_at) values ('access.policy', 'not json', 1)",
		);
		expect(() => runMigrations(db)).not.toThrow();
	});

	test("button or command chosen after the update stays as chosen", () => {
		const db = withOwner(dbBefore());
		runMigrations(db);
		const policy = readPolicy(db);
		policy.signin.lan.newDevices = "button";
		writePolicy(db, policy, "owner", 2);
		runMigrations(db);
		expect(readPolicy(db).signin.lan.newDevices).toBe("button");
	});
});
