import { randomBytes } from "node:crypto";
import {
	copyFileSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, test } from "vitest";
import { createPassKeys } from "../app-login/keys.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { SecretStore } from "../secrets/store.js";
import { ENDED_TABLES, KEPT_TABLES, signEverybodyOut } from "./sign-outs.js";

const NOW = 1_800_000_000_000;

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

function folder(): string {
	const dir = mkdtempSync(join(tmpdir(), "neo-sign-outs-"));
	cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

/** A database of neod with one of everything that signs somebody in, and some of what a restore keeps. Closed. */
function seeded(): string {
	const path = join(folder(), "neo.db");
	const db = openDb(path);
	runMigrations(db);
	db.$client.exec(`
		insert into owner (id, password_hash, created_at) values ('owner', 'the hash', 1);
		insert into session (id, token_hash, owner_id, created_at, last_seen_at, expires_at, revoked_at, ended_by) values
			('live', 't1', 'owner', 1, 1, 2, null, null),
			('idle', 't2', 'owner', 1, 1, 2, 5, 'idle'),
			('left', 't3', 'owner', 1, 1, 2, 6, 'revoked');
		insert into login_device (id, token_hash, name, created_at, approved_at, approved_via, revoked_at) values
			('d1', 'h1', 'Laptop', 1, 1, 'cli', null),
			('d2', 'h2', 'Phone', 1, 1, 'cli', 7);
		insert into api_token (id, name, hash, prefix, ceiling, created_at, kind, revoked_at) values
			('a1', 'Laptop', 'h1', 'p1', 'read', 1, 'mcp', null),
			('a2', 'Phone', 'h2', 'p2', 'read', 1, 'drop-upload', 8),
			('a3', 'Shortcut', 'h3', 'p3', 'read', 1, 'drop-upload', null);
		insert into login_approval (id, challenge_hash, ip_hash, device_name, network, via, created_at, expires_at)
			values (1, 'c', 'i', 'Tablet', 'lan', 'button', 1, 2);
		insert into login_approval_mark (id, code, contested) values (1, 'k7m2qx', 0);
		insert into login_request (id, challenge_hash, ip_hash, ip, device_name, network, via, method, code, state, created_at, expires_at, taken_at)
			values ('r1', 'c1', 'i', '192.168.1.5', 'Tablet', 'lan', 'button', 'password', 'k7m2qx', 'waiting', 1, 2, null),
				('r2', 'c2', 'i', '192.168.1.6', 'Phone', 'lan', 'button', 'password', '', 'approved', 1, 2, null),
				('r3', 'c3', 'i', '192.168.1.7', 'Laptop', 'lan', 'button', 'password', '', 'refused', 1, 2, null);
		insert into app_grant (id, token_hash, kind, person_id, session_id, route_id, host, subject, network, created_at, expires_at, last_seen_at)
			select 'g1', 'g', 'login', id, 'live', 'r', 'app.example.com', 's', 'lan', 1, 2, 1 from app_person where kind = 'owner';
		insert into signin_failure (key, failures, last_at) values ('network:lan', 12, 1);
		create table if not exists app_pass_key (id text primary key not null, public_jwk text not null,
			created_at integer not null, signs_from integer not null, retired_at integer);
		insert into app_pass_key (id, public_jwk, created_at, signs_from) values ('k1', '{}', 1, 1);
		insert into sealed_secret (name, blob, updated_at) values
			('app-login/pass-key/k1', 'sealed', 1),
			('something/else', 'sealed too', 1);
		insert into passkey (id, credential_id, public_key, device_type, backed_up, rp_id, name, created_at)
			values ('p1', 'cred', x'010203', 'singleDevice', 0, 'example.com', 'Key', 1);
		insert into app_person (id, kind, short_name, email, state, created_at, updated_at) values
			('guest1', 'guest', 'robin', 'robin@example.com', 'active', 1, 1),
			('guest2', 'guest', 'kim', 'kim@example.com', 'invited', 1, 1),
			('guest3', 'guest', 'lee', 'lee@example.com', 'removed', 1, 3),
			('guest4', 'guest', 'noa', 'noa@example.com', 'off', 1, 4);
		insert into app_passkey (id, person_id, credential_id, public_key, counter, rp_id, name, created_at)
			values ('gp1', 'guest1', 'gcred', x'01', 0, 'example.com', 'Phone', 1);
		insert into app_session (id, token_hash, person_id, passkey_id, network, created_at, expires_at)
			values ('gs1', 'gt', 'guest1', 'gp1', 'lan', 1, 2);
		insert into app_grant (id, token_hash, kind, person_id, guest_session_id, route_id, host, subject, network, created_at, expires_at, last_seen_at)
			values ('g2', 'gg', 'login', 'guest1', 'gs1', 'r', 'app.example.com', 's', 'lan', 1, 2, 1);
		insert into app_invite (id, person_id, secret_hash, created_at, expires_at) values ('i1', 'guest1', 'ih', 1, 2);
		insert into app_access (person_id, owner_kind, owner_ref, created_at) values ('guest1', 'stack', 'immich', 1);
		insert into app_assistant_access (id, client_id, session_id, chat_id, name, host, upstream, passkey, created_at, expires_at)
			values ('aa1', 'c', 'live', 'chat', 'Immich', 'immich.example.com', '{}', 0, 1, 2);
		insert into app_assistant_request (access_id, at, method, path) values ('aa1', 1, 'GET', '/');
		insert into oidc_client (id, name, redirect_uris, created_at) values ('c1', 'App', '[]', 1);
		insert into oidc_client_access (client_id, person_id, created_at)
			select 'c1', id, 1 from app_person where kind = 'owner';
		insert into oidc_record (model, id_hash, payload, expires_at) values ('Session', 'h', '{}', 2);
		insert into oidc_key (id, public_jwk, created_at, signs_from) values ('o1', '{}', 1, 1);
		insert into sealed_secret (name, blob, updated_at) values
			('app-login/provider-key/o1', 'sealed', 1),
			('app-login/client/c1', 'kept', 1);
	`);
	db.$client.close();
	return path;
}

const read = (path: string, sql: string): unknown[] => {
	const client = new Database(path, { readonly: true, fileMustExist: true });
	try {
		return client.prepare(sql).all();
	} finally {
		client.close();
	}
};

/** For each table of which a restore ends something: how many of its rows still sign somebody in. */
const STILL_GOOD: Record<string, string> = {
	api_token: "select count(*) as n from api_token where revoked_at is null",
	app_assistant_access:
		"select count(*) as n from app_assistant_access where ended_at is null",
	app_grant: "select count(*) as n from app_grant",
	app_invite: "select count(*) as n from app_invite",
	app_person:
		"select count(*) as n from app_person where kind = 'guest' and state in ('invited', 'active')",
	app_session: "select count(*) as n from app_session",
	app_pass_key: "select count(*) as n from app_pass_key",
	login_approval: "select count(*) as n from login_approval",
	login_approval_mark: "select count(*) as n from login_approval_mark",
	// an answered request stays in the list; a waiting one and an approval not yet picked up do not come back
	login_request:
		"select count(*) as n from login_request where state = 'waiting' or (state = 'approved' and taken_at is null)",
	login_device:
		"select count(*) as n from login_device where revoked_at is null",
	oidc_key: "select count(*) as n from oidc_key",
	oidc_record: "select count(*) as n from oidc_record",
	sealed_secret:
		"select count(*) as n from sealed_secret where name like 'app-login/pass-key/%' or name like 'app-login/provider-key/%'",
	session: "select count(*) as n from session where revoked_at is null",
	signin_failure: "select count(*) as n from signin_failure",
};

describe("signEverybodyOut", () => {
	// A table put on the list without its statement, or without its row here, fails.
	test("each table on the ended list had something before and has nothing after", () => {
		expect(Object.keys(STILL_GOOD).sort()).toEqual([...ENDED_TABLES].sort());
		const path = seeded();
		for (const [table, sql] of Object.entries(STILL_GOOD))
			expect(read(path, sql), table).not.toEqual([{ n: 0 }]);
		expect(signEverybodyOut(path, NOW)).toBeNull();
		for (const [table, sql] of Object.entries(STILL_GOOD))
			expect(read(path, sql), table).toEqual([{ n: 0 }]);
	});

	test("the key that signs passes for apps ends, and neod makes a new one", async () => {
		const path = join(folder(), "neo.db");
		const vault = randomBytes(32);
		const open = () => {
			const db = openDb(path);
			runMigrations(db);
			const keys = createPassKeys(
				db,
				new SecretStore(db, vault, () => NOW),
				() => NOW,
			);
			return { db, keys };
		};
		const before = open();
		const old = (await before.keys.signing())?.kid;
		expect(old).toEqual(expect.any(String));
		before.db.$client.close();
		expect(signEverybodyOut(path, NOW)).toBeNull();
		const after = open();
		cleanup.push(() => after.db.$client.close());
		expect(after.keys.published().keys).toEqual([]);
		const next = (await after.keys.signing())?.kid;
		expect(next).toEqual(expect.any(String));
		expect(next).not.toBe(old);
		expect(after.keys.published().keys.map((k) => k.kid)).toEqual([next]);
	});

	test("everybody is signed out", () => {
		const path = seeded();
		expect(signEverybodyOut(path, NOW)).toBeNull();
		for (const table of [
			"app_grant",
			"login_approval",
			"login_approval_mark",
			"signin_failure",
			"app_pass_key",
			"oidc_record",
			"oidc_key",
		])
			expect(read(path, `select * from ${table}`), table).toEqual([]);
		// an app keeps its secret: the other side holds it too
		expect(read(path, "select name from sealed_secret order by name")).toEqual([
			{ name: "app-login/client/c1" },
			{ name: "something/else" },
		]);
		expect(read(path, "select id from oidc_client")).toEqual([{ id: "c1" }]);
		expect(read(path, "select client_id from oidc_client_access")).toEqual([
			{ client_id: "c1" },
		]);
		expect(
			read(path, "select id, revoked_at, ended_by from session order by id"),
		).toEqual([
			{ id: "idle", revoked_at: 5, ended_by: "revoked" },
			{ id: "left", revoked_at: 6, ended_by: "revoked" },
			{ id: "live", revoked_at: NOW, ended_by: "revoked" },
		]);
		expect(
			read(path, "select id, revoked_at from login_device order by id"),
		).toEqual([
			{ id: "d1", revoked_at: NOW },
			{ id: "d2", revoked_at: 7 },
		]);
		expect(
			read(path, "select id, revoked_at from api_token order by id"),
		).toEqual([
			{ id: "a1", revoked_at: NOW },
			{ id: "a2", revoked_at: 8 },
			{ id: "a3", revoked_at: NOW },
		]);
		for (const table of ["app_invite", "app_session"])
			expect(read(path, `select * from ${table}`), table).toEqual([]);
		// what a guest may open and the passkey they signed in with stay as they are
		expect(read(path, "select id from app_passkey")).toEqual([{ id: "gp1" }]);
		expect(read(path, "select person_id, owner_ref from app_access")).toEqual([
			{ person_id: "guest1", owner_ref: "immich" },
		]);
		expect(read(path, "select password_hash from owner")).toEqual([
			{ password_hash: "the hash" },
		]);
		expect(read(path, "select id from passkey")).toEqual([{ id: "p1" }]);
		// the record of what the Assistant did stays
		expect(read(path, "select id from app_assistant_access")).toEqual([
			{ id: "aa1" },
		]);
		expect(read(path, "select path from app_assistant_request")).toEqual([
			{ path: "/" },
		]);
		expect(
			read(
				path,
				"select ts, actor from audit where action = 'restore.signed-out'",
			),
		).toEqual([{ ts: NOW, actor: "restore" }]);
	});

	test("switches every guest off and leaves the owner active, removed stays removed", () => {
		const path = seeded();
		expect(signEverybodyOut(path, NOW)).toBeNull();
		expect(
			read(
				path,
				"select id, state, updated_at from app_person where kind = 'guest' order by id",
			),
		).toEqual([
			{ id: "guest1", state: "off", updated_at: NOW },
			{ id: "guest2", state: "off", updated_at: NOW },
			{ id: "guest3", state: "removed", updated_at: 3 },
			{ id: "guest4", state: "off", updated_at: 4 },
		]);
		// whoever is not removed is marked: switching them on says that the passkeys are as in the backup
		expect(
			read(
				path,
				"select id from app_person where kind = 'guest' and restored_at is not null order by id",
			),
		).toEqual([{ id: "guest1" }, { id: "guest2" }, { id: "guest4" }]);
		expect(
			read(path, "select state from app_person where kind = 'owner'"),
		).toEqual([{ state: "active" }]);
	});

	test("marks the owner too: their passkeys for outside wait until they are confirmed", () => {
		const path = seeded();
		expect(signEverybodyOut(path, NOW)).toBeNull();
		expect(
			read(path, "select restored_at from app_person where kind = 'owner'"),
		).toEqual([{ restored_at: NOW }]);
	});

	test("marks neod's login method at Cloudflare: nothing there changes until the owner says so", () => {
		const path = seeded();
		const client = new Database(path);
		client
			.prepare("insert into setting (key, value, updated_at) values (?, ?, 1)")
			.run("signin-cloudflare-method", '{"idpId":"abc"}');
		client.close();

		expect(signEverybodyOut(path, NOW)).toBeNull();
		const [row] = read(
			path,
			"select value from setting where key = 'signin-cloudflare-method'",
		) as { value: string }[];
		expect(JSON.parse(row?.value ?? "")).toEqual({
			idpId: "abc",
			afterRestore: true,
		});
	});

	test("the change is in the database file itself", () => {
		const path = seeded();
		expect(signEverybodyOut(path, NOW)).toBeNull();
		expect(existsSync(`${path}-wal`)).toBe(false);
		expect(existsSync(`${path}-shm`)).toBe(false);
		const alone = join(folder(), "neo.db");
		copyFileSync(path, alone);
		expect(read(alone, "select * from app_grant")).toEqual([]);
		expect(
			read(
				alone,
				"select count(*) as live from session where revoked_at is null",
			),
		).toEqual([{ live: 0 }]);
	});

	test("a database somebody else holds open is not ready", () => {
		const path = seeded();
		const other = openDb(path);
		cleanup.push(() => other.$client.close());
		other.$client.prepare("select count(*) from session").get();
		expect(signEverybodyOut(path, NOW)).toMatch(/^SQLITE_BUSY/);
	}, 20_000);

	test("a database without the newer tables is fine", () => {
		const path = join(folder(), "neo.db");
		const client = new Database(path);
		client.exec(
			"create table session (id text primary key, revoked_at integer); insert into session values ('s', null)",
		);
		client.close();
		expect(signEverybodyOut(path, NOW)).toBeNull();
		expect(read(path, "select revoked_at from session")).toEqual([
			{ revoked_at: NOW },
		]);
	});

	test("a file that is no database is told by SQLite's code", () => {
		const path = join(folder(), "neo.db");
		writeFileSync(path, "not a database, only some text\n".repeat(20));
		expect(signEverybodyOut(path, NOW)).toBe("SQLITE_NOTADB");
	});

	test("a missing file is said and is not created", () => {
		const path = join(folder(), "neo.db");
		expect(signEverybodyOut(path, NOW)).toBe("ENOENT");
		expect(existsSync(path)).toBe(false);
	});

	test("a link in place of the database leaves the other file alone", () => {
		const target = seeded();
		const before = readFileSync(target);
		const path = join(folder(), "neo.db");
		symlinkSync(target, path);
		expect(signEverybodyOut(path, NOW)).toBe("NOT_A_FILE");
		expect(readFileSync(target).equals(before)).toBe(true);
	});

	test("can run twice", () => {
		const path = seeded();
		expect(signEverybodyOut(path, NOW)).toBeNull();
		expect(signEverybodyOut(path, NOW + 1)).toBeNull();
		expect(
			read(path, "select revoked_at from session where id = 'live'"),
		).toEqual([{ revoked_at: NOW }]);
	});

	// A table with such a name that is added later has to be put on one of the two lists.
	test("every table that may hold a sign-in is on one of the two lists", () => {
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		runMigrations(db);
		const tables = db.$client
			.prepare("select name from sqlite_master where type = 'table'")
			.pluck()
			.all() as string[];
		const named = tables.filter((name) =>
			/session|device|approval|grant|token|passkey|pass_key|recovery|signin|invit|sealed|subscription|link|ssh_key|^app_|^oidc_/.test(
				name,
			),
		);
		const listed = [...ENDED_TABLES, ...KEPT_TABLES];
		expect(named.filter((name) => !listed.includes(name))).toEqual([]);
		expect(ENDED_TABLES.filter((name) => KEPT_TABLES.includes(name))).toEqual(
			[],
		);
	});
});
