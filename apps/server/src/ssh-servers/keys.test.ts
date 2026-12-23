import { randomBytes } from "node:crypto";
import { inspect } from "node:util";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { sealedSecret } from "../db/schema.js";
import { SecretStore } from "../secrets/store.js";
import { generateKey } from "../vault/keys.js";
import { ServerKeys, ServerPasswords } from "./keys.js";
import { SshServerStore } from "./store.js";

const PASSWORD = "pw-PLANTED-7f3a9c";

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

function setup(vaultOn = true) {
	const db = openDb(":memory:");
	runMigrations(db);
	cleanup.push(() => db.$client.close());
	const clock = { now: 1000 };
	const dataKey = vaultOn ? randomBytes(32) : undefined;
	const secrets = new SecretStore(db, dataKey, () => clock.now);
	const vault = dataKey ? { db, dataKey, now: () => clock.now } : undefined;
	const store = new SshServerStore(db, () => clock.now);
	const keys = new ServerKeys(secrets, vault);
	const passwords = new ServerPasswords(secrets, store, () => clock.now);
	const server = store.insert({
		name: "web-02",
		address: "192.168.1.50",
		user: "user",
	});
	return { db, clock, secrets, vault, store, keys, passwords, server };
}

/** Every value of every table, as text. */
function everything(db: ReturnType<typeof openDb>): string {
	const tables = db.$client
		.prepare("select name from sqlite_master where type = 'table'")
		.pluck()
		.all() as string[];
	return tables
		.map((table) =>
			db.$client
				.prepare(`select * from "${table}"`)
				.raw()
				.all()
				.map((row) =>
					(row as unknown[])
						.map((v) => (Buffer.isBuffer(v) ? v.toString("latin1") : String(v)))
						.join("|"),
				)
				.join("\n"),
		)
		.join("\n");
}

const forms = (secret: string) => [
	secret,
	Buffer.from(secret).toString("base64"),
	JSON.stringify(secret).slice(1, -1),
];

describe("ServerKeys", () => {
	test("makes one key for a server, sealed, and the line for authorized_keys", () => {
		const t = setup();
		const made = t.keys.ensure(t.server.id);
		expect(made.publicKey).toMatch(/^ssh-ed25519 [A-Za-z0-9+/]+=*$/);
		expect(made.publicLine).toBe(
			`restrict,pty ${made.publicKey} neod-${t.server.id}`,
		);
		expect(made.fingerprint).toMatch(/^SHA256:/);
		// the same key the next time
		expect(t.keys.ensure(t.server.id)).toEqual(made);
		expect(t.keys.publicOf(t.server)).toEqual(made);
		expect(JSON.stringify(made)).not.toContain("PRIVATE KEY");
		// sealed, under its own name
		expect(t.secrets.list("ssh-servers/").map((s) => s.name)).toEqual([
			`ssh-servers/${t.server.id}/key`,
		]);
		expect(everything(t.db)).not.toContain("PRIVATE KEY");
	});

	test("the private key is reached through privateOf only", () => {
		const t = setup();
		t.keys.ensure(t.server.id);
		expect(t.keys.privateOf(t.server)).toContain(
			"-----BEGIN OPENSSH PRIVATE KEY-----",
		);
		expect(inspect(t.keys, { depth: 5 })).not.toContain("PRIVATE KEY");
	});

	test("a key of Security & keys is used in its place, and is gone when it is deleted there", () => {
		const t = setup();
		if (!t.vault) throw new Error("vault");
		generateKey(t.vault, { actor: "owner" }, { name: "first" });
		generateKey(t.vault, { actor: "owner" }, { name: "work" });
		const id = t.keys.vaultKeyId("work");
		const row = t.store.update(t.server.id, {
			keySource: "vault",
			vaultKeyId: id,
		});
		const info = t.keys.publicOf(row);
		expect(info.vaultKeyName).toBe("work");
		expect(info.publicLine).toBe(
			`restrict,pty ${info.publicKey} neod-${row.id}`,
		);
		expect(t.keys.privateOf(row)).toContain("PRIVATE KEY");
		// no key of its own was made
		expect(t.secrets.list("ssh-servers/")).toEqual([]);
		t.db.$client.prepare("delete from ssh_key where name = 'work'").run();
		// a new key of the same name is another key
		generateKey(t.vault, { actor: "owner" }, { name: "work" });
		const gone =
			"The key chosen for web-02 is gone. Choose another in Servers › web-02 › Sign-in.";
		expect(() => t.keys.privateOf(row)).toThrow(gone);
		expect(() => t.keys.publicOf(row)).toThrow(gone);
		expect(() => t.keys.vaultKeyId("nope")).toThrow("No key named nope");
	});

	test("with the vault off every way says the existing sentence", () => {
		const t = setup(false);
		const off = 'The ssh key vault is off (run "sudo neo secrets init")';
		expect(() => t.keys.ensure(t.server.id)).toThrow(off);
		expect(() => t.keys.privateOf(t.server)).toThrow(off);
		expect(() => t.keys.vaultKeyId("work")).toThrow(off);
		expect(() => t.passwords.save(t.server.id, PASSWORD)).toThrow(off);
		expect(t.store.require(t.server.id).passwordSavedAt).toBeNull();
	});

	test("forget removes the key", () => {
		const t = setup();
		t.keys.ensure(t.server.id);
		t.keys.forget(t.server.id);
		expect(t.secrets.list("ssh-servers/")).toEqual([]);
		expect(() => t.keys.privateOf(t.server)).toThrow(
			"neod is not signed in to web-02.",
		);
	});
});

describe("ServerPasswords", () => {
	test("saves sealed, raises the epoch, and is in no other place", () => {
		const t = setup();
		t.clock.now = 5000;
		t.passwords.save(t.server.id, PASSWORD);
		const row = t.store.require(t.server.id);
		expect(row).toMatchObject({ passwordSavedAt: 5000, passwordEpoch: 1 });
		expect(t.passwords.has(t.server.id)).toBe(true);
		const dump = everything(t.db);
		for (const form of forms(PASSWORD)) expect(dump).not.toContain(form);
		expect(t.passwords.getter(t.server.id, 1)()).toBe(PASSWORD);
	});

	test("the sealed row does not open under another server's name", () => {
		const t = setup();
		const other = t.store.insert({
			name: "db-01",
			address: "192.168.1.51",
			user: "user",
		});
		t.passwords.save(t.server.id, PASSWORD);
		t.passwords.save(other.id, "something else");
		const rows = t.db.select().from(sealedSecret).all();
		const mine = rows.find((r) => r.name.includes(t.server.id));
		if (!mine) throw new Error("no row");
		t.db.$client
			.prepare("update sealed_secret set blob = ? where name = ?")
			.run(mine.blob, `ssh-servers/${other.id}/password`);
		// nothing is handed out: the getter answers null, never another server's password
		expect(t.passwords.getter(other.id, 1)()).toBeNull();
	});

	test("a getter of another epoch gives nothing", () => {
		const t = setup();
		t.passwords.save(t.server.id, PASSWORD);
		const old = t.passwords.getter(t.server.id, 1);
		t.passwords.save(t.server.id, "a new one");
		expect(old()).toBeNull();
		expect(t.passwords.getter(t.server.id, 2)()).toBe("a new one");
		t.passwords.retry(t.server.id);
		expect(t.passwords.getter(t.server.id, 2)()).toBeNull();
		expect(t.passwords.getter(t.server.id, 3)()).toBe("a new one");
	});

	test("save, retry and forget clear the refused mark; forget removes the password", () => {
		const t = setup();
		t.passwords.save(t.server.id, PASSWORD);
		const mark = () =>
			t.store.update(t.server.id, {
				passwordRefusedAt: 1,
				passwordRefusedReason: "other",
				passwordRefusedQuestion: "Colour?",
			});
		const unmarked = {
			passwordRefusedAt: null,
			passwordRefusedReason: null,
			passwordRefusedQuestion: null,
		};
		mark();
		t.passwords.retry(t.server.id);
		expect(t.store.require(t.server.id)).toMatchObject(unmarked);
		mark();
		t.passwords.save(t.server.id, PASSWORD);
		expect(t.store.require(t.server.id)).toMatchObject(unmarked);
		mark();
		t.passwords.forget(t.server.id);
		expect(t.store.require(t.server.id)).toMatchObject({
			...unmarked,
			passwordSavedAt: null,
			passwordEpoch: 4,
		});
		expect(t.passwords.has(t.server.id)).toBe(false);
		expect(t.passwords.getter(t.server.id, 4)()).toBeNull();
		expect(t.secrets.list("ssh-servers/")).toEqual([]);
	});

	test("a change of the row and of the password happen together or not at all", () => {
		const t = setup();
		t.passwords.save(t.server.id, PASSWORD);
		expect(() =>
			t.store.transaction(() => {
				t.passwords.forget(t.server.id);
				throw new Error("stop");
			}),
		).toThrow("stop");
		expect(t.passwords.has(t.server.id)).toBe(true);
		expect(t.store.require(t.server.id).passwordEpoch).toBe(1);
	});
});
