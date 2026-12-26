import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "./migrate.js";
import { openDb } from "./open.js";
import { audit, owner, session, sshKey } from "./schema.js";

const cleanup: Array<() => void> = [];

afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

function freshDb() {
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	runMigrations(db);
	return db;
}

/** The one row an upgrade writes by itself: since when the clean-up looks at who started a backup (0094). */
const KEEP_SINCE = {
	key: "backup.keep-since",
	value: expect.stringMatching(/^\d{13}$/),
	updated_at: expect.any(Number),
};
const DEVICES_NOTE = {
	key: "signin.devicesNote",
	value: "true",
	updated_at: expect.any(Number),
};

describe("openDb", () => {
	test("applies the connection pragmas on :memory:", () => {
		const { $client } = openDb(":memory:");
		cleanup.push(() => $client.close());
		const pragma = (name: string) => $client.pragma(name, { simple: true });
		expect(pragma("busy_timeout")).toBe(5000);
		expect(pragma("synchronous")).toBe(1); // NORMAL
		expect(pragma("secure_delete")).toBe(1); // ON
		expect(pragma("foreign_keys")).toBe(1); // ON
	});

	test("creates the database file, and its WAL files, readable by the owner only", () => {
		const dir = mkdtempSync(join(tmpdir(), "neo-db-"));
		cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
		const file = join(dir, "neo.db");
		const db = openDb(file);
		cleanup.push(() => db.$client.close());
		runMigrations(db);
		for (const path of [file, `${file}-wal`, `${file}-shm`]) {
			expect(statSync(path).mode & 0o777, path).toBe(0o600);
		}
	});

	test("uses WAL journal mode on a file database", () => {
		const dir = mkdtempSync(join(tmpdir(), "neo-db-"));
		cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
		const db = openDb(join(dir, "neo.db"));
		cleanup.push(() => db.$client.close());
		expect(db.$client.pragma("journal_mode", { simple: true })).toBe("wal");
	});
});

describe("runMigrations", () => {
	test("creates the tables and is idempotent", () => {
		const db = freshDb();
		expect(() => runMigrations(db)).not.toThrow();
		const tables = db.$client
			.prepare("select name from sqlite_master where type = 'table'")
			.pluck()
			.all();
		expect(tables).toEqual(
			expect.arrayContaining([
				"owner",
				"session",
				"audit",
				"setting",
				"job",
				"metric_sample",
				"ssh_key",
				"terminal_session",
				"terminal_attachment",
			]),
		);
	});
});

describe("migration 0005_jobs", () => {
	test("migrations add the job columns idempotently", () => {
		const db = freshDb();
		runMigrations(db);
		runMigrations(db);
		const columns = db.$client
			.prepare("select name from pragma_table_info('job')")
			.pluck()
			.all();
		expect(columns).toEqual(
			expect.arrayContaining([
				"id",
				"kind",
				"state",
				"progress",
				"message",
				"created_at",
				"updated_at",
				"target",
				"steps",
				"result",
				"params",
				"runner",
			]),
		);
		const applied = db.$client
			.prepare("select count(*) from __drizzle_migrations")
			.pluck()
			.get();
		// One row per entry of the journal (a count here would conflict whenever two milestones add a migration).
		const journal = JSON.parse(
			readFileSync(
				new URL("../../drizzle/meta/_journal.json", import.meta.url),
				"utf8",
			),
		) as { entries: unknown[] };
		expect(applied).toBe(journal.entries.length);
	});

	test("a job row from before 0005 keeps working with null new columns", () => {
		const db = freshDb();
		db.$client
			.prepare(
				"insert into job (id, kind, state, created_at, updated_at) values ('abcdef012345', 'iso.upload', 'queued', 1, 1)",
			)
			.run();
		const row = db.$client
			.prepare("select target, steps, result, params, runner from job")
			.get();
		expect(row).toEqual({
			target: null,
			steps: null,
			result: null,
			params: null,
			runner: null,
		});
	});
});

describe("schema", () => {
	test("session.token_hash is unique", () => {
		const db = freshDb();
		db.insert(owner)
			.values({ id: "o1", passwordHash: "hash", createdAt: 1 })
			.run();
		const row = {
			ownerId: "o1",
			createdAt: 1,
			lastSeenAt: 1,
			expiresAt: 2,
			tokenHash: "same",
		};
		db.insert(session)
			.values({ ...row, id: "s1" })
			.run();
		expect(() =>
			db
				.insert(session)
				.values({ ...row, id: "s2" })
				.run(),
		).toThrow(/UNIQUE/);
	});

	test("ssh_key.name is unique and is_default defaults to false", () => {
		const db = freshDb();
		const row = {
			publicKey: "ssh-ed25519 AAAA neo-terminal",
			privateKeyEnc: "v1.x.y.z",
			fingerprint: "SHA256:abc",
			createdAt: 1,
		};
		db.insert(sshKey)
			.values({ ...row, id: "k1", name: "id_neo_ed25519" })
			.run();
		expect(db.select().from(sshKey).get()?.isDefault).toBe(false);
		expect(() =>
			db
				.insert(sshKey)
				.values({ ...row, id: "k2", name: "id_neo_ed25519" })
				.run(),
		).toThrow(/UNIQUE/);
	});

	test("at most one ssh_key is the default", () => {
		const db = freshDb();
		const row = {
			publicKey: "ssh-ed25519 AAAA neo-terminal",
			privateKeyEnc: "v1.x.y.z",
			fingerprint: "SHA256:abc",
			createdAt: 1,
		};
		db.insert(sshKey)
			.values({ ...row, id: "k1", name: "a", isDefault: true })
			.run();
		db.insert(sshKey)
			.values({ ...row, id: "k2", name: "b", isDefault: false })
			.run();
		db.insert(sshKey)
			.values({ ...row, id: "k3", name: "c", isDefault: false })
			.run();
		expect(() =>
			db
				.insert(sshKey)
				.values({ ...row, id: "k4", name: "d", isDefault: true })
				.run(),
		).toThrow(/UNIQUE/);
	});

	test("audit ms timestamps round trip unchanged", () => {
		const db = freshDb();
		const ts = 1_790_000_000_123;
		db.insert(audit)
			.values({
				ts,
				actor: "owner",
				action: "auth.login",
				detail: { ok: true },
			})
			.run();
		const [row] = db.select().from(audit).all();
		expect(row?.ts).toBe(ts);
		expect(row?.detail).toEqual({ ok: true });
	});
});

describe("migration journal", () => {
	test("`when` is strictly increasing and never in the future (drizzle skips an entry that is not newer than the last applied one)", () => {
		const journal = JSON.parse(
			readFileSync(
				new URL("../../drizzle/meta/_journal.json", import.meta.url),
				"utf8",
			),
		) as { entries: Array<{ tag: string; when: number }> };
		expect(journal.entries.length).toBeGreaterThan(1);
		for (const [i, entry] of journal.entries.entries()) {
			expect(entry.when, entry.tag).toBeLessThanOrEqual(Date.now());
			const before = journal.entries[i - 1];
			if (before) expect(entry.when, entry.tag).toBeGreaterThan(before.when);
		}
	});

	test("0145 to 0149 stay unused: the journal went from 0144 to Memory's 0150, and one added between would never run there", () => {
		const taken = readdirSync(new URL("../../drizzle", import.meta.url)).filter(
			(name) => /^014[5-9]_/.test(name),
		);
		expect(taken).toEqual([]);
		expect(
			readFileSync(
				new URL("../../../../docs/contributing.md", import.meta.url),
				"utf8",
			),
		).toContain("The numbers 0145 to 0149");
	});
});

describe("migration journal entries", () => {
	test("`idx` is the position, tags are unique, numbered and in the order of `when`, and every tag has its file", () => {
		const journal = JSON.parse(
			readFileSync(
				new URL("../../drizzle/meta/_journal.json", import.meta.url),
				"utf8",
			),
		) as { entries: Array<{ idx: number; tag: string }> };
		const numbers = journal.entries.map((e) => e.tag.slice(0, 4));
		expect(new Set(numbers).size).toBe(numbers.length);
		expect([...numbers].sort()).toEqual(numbers);
		for (const [i, entry] of journal.entries.entries()) {
			expect(entry.idx, entry.tag).toBe(i);
			expect(
				existsSync(new URL(`../../drizzle/${entry.tag}.sql`, import.meta.url)),
				entry.tag,
			).toBe(true);
		}
	});
});

describe("migration 0006_iso_upload", () => {
	test("creates the iso_upload table with its defaults", () => {
		const db = freshDb();
		runMigrations(db);
		const columns = db.$client
			.prepare("select name from pragma_table_info('iso_upload')")
			.pluck()
			.all();
		expect(columns).toEqual([
			"id",
			"name",
			"size_bytes",
			"received_bytes",
			"created_at",
			"updated_at",
			"state",
		]);
		db.$client
			.prepare(
				"insert into iso_upload (id, name, size_bytes, received_bytes, created_at, updated_at) values ('0123456789abcdef0123456789abcdef', 'a.iso', 10, 0, 1, 1)",
			)
			.run();
		expect(
			db.$client.prepare("select state from iso_upload").pluck().get(),
		).toBe("open");
	});
});

describe("migration 0007_machine_events", () => {
	test("creates machine_event with its index and machine_runtime", () => {
		const db = freshDb();
		runMigrations(db);
		const columns = (table: string) =>
			db.$client
				.prepare(`select name from pragma_table_info('${table}')`)
				.pluck()
				.all();
		expect(columns("machine_event")).toEqual([
			"id",
			"uuid",
			"ts",
			"level",
			"source",
			"message",
		]);
		expect(columns("machine_runtime")).toEqual([
			"uuid",
			"started_at",
			"stopped_at",
		]);
		expect(
			db.$client
				.prepare(
					"select name from pragma_index_list('machine_event') where name = 'machine_event_uuid_ts_idx'",
				)
				.pluck()
				.get(),
		).toBe("machine_event_uuid_ts_idx");
		for (const n of [1, 2]) {
			db.$client
				.prepare(
					"insert into machine_event (uuid, ts, level, source, message) values ('u', ?, 'info', 'neo', 'm')",
				)
				.run(n);
		}
		expect(
			db.$client
				.prepare("select id from machine_event order by id")
				.pluck()
				.all(),
		).toEqual([1, 2]);
	});
});

describe("migration 0008_vm_terminal", () => {
	test("creates vm_terminal_target; a machine name is unique and the port defaults to 22", () => {
		const db = freshDb();
		runMigrations(db);
		expect(
			db.$client
				.prepare("select name from pragma_table_info('vm_terminal_target')")
				.pluck()
				.all(),
		).toEqual([
			"machine_uuid",
			"machine_name",
			"user",
			"port",
			"enrolled_at",
			"host_key_alias",
			// added by 0012_vm_terminal_tmux
			"tmux_present",
			"tmux_checked_at",
		]);
		const insert = db.$client.prepare(
			"insert into vm_terminal_target (machine_uuid, machine_name, user, enrolled_at, host_key_alias) values (?, ?, 'user', 1, 'neo-vm-x')",
		);
		insert.run("u1", "dev-box");
		expect(
			db.$client.prepare("select port from vm_terminal_target").pluck().get(),
		).toBe(22);
		expect(() => insert.run("u2", "dev-box")).toThrow();
	});
});

describe("migration 0015_stacks", () => {
	test("migrations add the stack tables idempotently", () => {
		const db = freshDb();
		runMigrations(db);
		const tables = db.$client
			.prepare("select name from sqlite_master where type = 'table'")
			.pluck()
			.all();
		expect(tables).toEqual(
			expect.arrayContaining([
				"stack",
				"stack_revision",
				"stack_env",
				"sealed_secret",
				"stack_ip",
				"stack_subnet",
			]),
		);
		expect(
			db.$client
				.prepare("select count(*) from __drizzle_migrations")
				.pluck()
				.get(),
		).toBeGreaterThan(8);
	});

	test("a stack name, an address and a subnet are unique", () => {
		const db = freshDb();
		const insertStack = (id: string, name: string) =>
			db.$client
				.prepare(
					"insert into stack (id, name, source_kind, source, tags, auto_deploy, restart_policy, hooks, limits, created_at, updated_at) values (?, ?, 'inline', '{}', '[]', '{}', 'compose', '{}', '{}', 1, 1)",
				)
				.run(id, name);
		insertStack("aaaaaaaaaaaa", "one");
		expect(() => insertStack("bbbbbbbbbbbb", "one")).toThrow(/UNIQUE/);
		const ip = db.$client.prepare(
			"insert into stack_ip (stack_id, service, ip) values (?, ?, ?)",
		);
		ip.run("aaaaaaaaaaaa", "web", "172.30.1.1");
		expect(() => ip.run("bbbbbbbbbbbb", "web", "172.30.1.1")).toThrow(/UNIQUE/);
	});
});

describe("migration 0012_vm_terminal_tmux", () => {
	test("an enrolment from before has no tmux flag (unknown, not missing)", () => {
		const db = freshDb();
		runMigrations(db);
		db.$client
			.prepare(
				"insert into vm_terminal_target (machine_uuid, machine_name, user, enrolled_at, host_key_alias) values ('u1', 'dev-box', 'user', 1, 'neo-vm-x')",
			)
			.run();
		expect(
			db.$client
				.prepare("select tmux_present, tmux_checked_at from vm_terminal_target")
				.get(),
		).toEqual({ tmux_present: null, tmux_checked_at: null });
	});
});

describe("migration 0009_gateway", () => {
	test("creates gateway_route; a label and an owner are each unique", () => {
		const db = freshDb();
		expect(
			db.$client
				.prepare("select name from pragma_table_info('gateway_route')")
				.pluck()
				.all(),
		).toEqual([
			"id",
			"label",
			"owner_kind",
			"owner_ref",
			"listener",
			"upstream",
			"access",
			"created_at",
			"updated_at",
			"auth",
			"owner_slot",
		]);
		const insert = db.$client.prepare(
			"insert into gateway_route (id, label, owner_kind, owner_ref, upstream, access, created_at, updated_at) values (?, ?, ?, ?, '{}', '{}', 1, 1)",
		);
		insert.run("a", "grafana", "stack", "grafana");
		expect(
			db.$client.prepare("select listener from gateway_route").pluck().get(),
		).toBe("internal");
		expect(() => insert.run("b", "grafana", "stack", "other")).toThrow();
		// the same owner and the same (empty) slot is still one route
		expect(() => insert.run("c", "other", "stack", "grafana")).toThrow();
		insert.run("d", "other", "machine", "grafana");
	});
});

describe("migration 0027_many_names: gateway route slot", () => {
	const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));

	test("the slot column is added (the stack route keeps '' until part 2, the machine route gets a slot in part 3), the owner index takes the slot in, and rerunning changes nothing", () => {
		const dir = mkdtempSync(join(tmpdir(), "neo-before-0027-"));
		cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
		const journal = JSON.parse(
			readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
		) as { entries: { idx: number; tag: string }[] };
		const entries = journal.entries.filter((e) => e.idx <= 26);
		mkdirSync(join(dir, "meta"));
		writeFileSync(
			join(dir, "meta", "_journal.json"),
			JSON.stringify({ ...journal, entries }),
		);
		for (const e of entries)
			copyFileSync(join(drizzleDir, `${e.tag}.sql`), join(dir, `${e.tag}.sql`));
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		migrate(db, { migrationsFolder: dir });
		const columns = () =>
			db.$client
				.prepare("select name from pragma_table_info('gateway_route')")
				.pluck()
				.all();
		expect(columns()).not.toContain("owner_slot");
		const insert = db.$client.prepare(
			"insert into gateway_route (id, label, owner_kind, owner_ref, upstream, access, created_at, updated_at) values (?, ?, ?, ?, '{}', '{}', 1, 1)",
		);
		insert.run("m", "vm", "machine", "d4c2a6e0-8b52-4a3e-9b57-0a6d6f8f1c11");
		insert.run("s", "blog", "stack", "blog");

		runMigrations(db);
		runMigrations(db);

		expect(columns()).toContain("owner_slot");
		expect(
			db.$client
				.prepare("select id, owner_slot from gateway_route order by id")
				.all(),
		).toEqual([
			// a machine's route gets a 12-hex slot in the same migration (part 3); a stack's gets its exposure id
			{ id: "m", owner_slot: expect.stringMatching(/^[0-9a-f]{12}$/) },
			{ id: "s", owner_slot: "" },
		]);
		const indexColumns = (name: string) =>
			db.$client
				.prepare(`select name from pragma_index_info('${name}') order by seqno`)
				.pluck()
				.all();
		const indexes = db.$client
			.prepare("select name from pragma_index_list('gateway_route')")
			.pluck()
			.all();
		expect(indexes).toContain("gateway_route_owner_unique");
		expect(indexColumns("gateway_route_owner_unique")).toEqual([
			"owner_kind",
			"owner_ref",
			"owner_slot",
		]);
		expect(indexColumns("gateway_route_label_unique")).toEqual(["label"]);
		// two slots of one owner can coexist now; the same slot twice cannot
		const withSlot = db.$client.prepare(
			"insert into gateway_route (id, label, owner_kind, owner_ref, owner_slot, upstream, access, created_at, updated_at) values (?, ?, 'stack', 'blog', ?, '{}', '{}', 1, 1)",
		);
		withSlot.run("s2", "blog2", "a");
		expect(() => withSlot.run("s3", "blog3", "a")).toThrow();
		expect(() => insert.run("s4", "blog4", "stack", "blog")).toThrow();
	});
});

describe("migration 0027_many_names: stack exposure rows", () => {
	const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));

	function before0027() {
		const dir = mkdtempSync(join(tmpdir(), "neo-before-0027b-"));
		cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
		const journal = JSON.parse(
			readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
		) as { entries: { idx: number; tag: string }[] };
		const entries = journal.entries.filter((e) => e.idx <= 26);
		mkdirSync(join(dir, "meta"));
		writeFileSync(
			join(dir, "meta", "_journal.json"),
			JSON.stringify({ ...journal, entries }),
		);
		for (const e of entries)
			copyFileSync(join(drizzleDir, `${e.tag}.sql`), join(dir, `${e.tag}.sql`));
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		migrate(db, { migrationsFolder: dir });
		return db;
	}

	function seedStack(
		db: ReturnType<typeof openDb>,
		id: string,
		internal: string | null,
	) {
		db.$client
			.prepare(
				"insert into stack (id, name, source_kind, source, tags, description, auto_deploy, restart_policy, hooks, limits, lan_access, internal, created_at, updated_at) values (?, ?, 'inline', '{}', '[]', '', '{}', 'compose', '{}', '{}', 0, ?, 7, 7)",
			)
			.run(id, id, internal);
	}

	test("each existing internal name becomes one row with a 12-hex id that its route's slot points at", () => {
		const db = before0027();
		seedStack(db, "blog", '{"service":"web","port":80}');
		seedStack(db, "wiki", '{"service":"app","port":3000}');
		seedStack(db, "bare", null);
		db.$client
			.prepare(
				"insert into stack_exposure (stack_id, label, service, port, enabled, access, auth, updated_at) values ('blog', 'myblog', 'web', 80, 1, '{\"kind\":\"any\"}', 'neo', 5)",
			)
			.run();
		const route = db.$client.prepare(
			"insert into gateway_route (id, label, owner_kind, owner_ref, upstream, access, created_at, updated_at) values (?, ?, ?, ?, '{}', '{}', 1, 1)",
		);
		route.run("r-blog", "myblog", "stack", "blog");
		route.run("r-wiki", "wiki", "stack", "wiki");
		route.run("r-vm", "vm", "machine", "blog");

		runMigrations(db);
		runMigrations(db);

		const rows = db.$client
			.prepare(
				"select id, stack_id, label, service, port, enabled, access, auth, updated_at from stack_exposure order by stack_id",
			)
			.all() as {
			id: string;
			stack_id: string;
			label: string;
			service: string;
			port: number;
			enabled: number;
			access: string;
			auth: string;
			updated_at: number;
		}[];
		expect(rows.map((r) => r.stack_id)).toEqual(["blog", "wiki"]);
		for (const r of rows) expect(r.id).toMatch(/^[0-9a-f]{12}$/);
		// the existing row keeps every choice, including `neo`
		expect(rows[0]).toMatchObject({
			label: "myblog",
			service: "web",
			port: 80,
			auth: "neo",
			updated_at: 5,
		});
		// a stack that only had `internal` gets its default label (the stack name), enabled, any access
		expect(rows[1]).toMatchObject({
			label: "wiki",
			service: "app",
			port: 3000,
			enabled: 1,
			auth: "none",
		});
		expect(JSON.parse(rows[1]?.access ?? "")).toEqual({ kind: "any" });
		const slots = db.$client
			.prepare("select id, owner_slot from gateway_route order by id")
			.all();
		expect(slots).toEqual([
			{ id: "r-blog", owner_slot: rows[0]?.id },
			{ id: "r-vm", owner_slot: expect.stringMatching(/^[0-9a-f]{12}$/) },
			{ id: "r-wiki", owner_slot: rows[1]?.id },
		]);
		const indexes = db.$client
			.prepare(
				"select name, [unique] as u from pragma_index_list('stack_exposure')",
			)
			.all() as { name: string; u: number }[];
		const label = indexes.find((i) => i.name === "stack_exposure_label_unique");
		expect(label?.u).toBe(1);
		const byStack = indexes.find((i) => i.name === "stack_exposure_stack_idx");
		expect(byStack?.u).toBe(0);
		// one stack can now hold several rows; a label cannot be held twice
		const add = db.$client.prepare(
			"insert into stack_exposure (id, stack_id, label, service, port, access, updated_at) values (?, 'blog', ?, 'web', 81, '{}', 1)",
		);
		add.run("b2", "blog-two");
		expect(() => add.run("b3", "blog-two")).toThrow();
	});

	test("an old duplicate label (a switched-off name) is renamed instead of failing the upgrade, and a default label already taken is made unique", () => {
		const db = before0027();
		seedStack(db, "a", null);
		seedStack(db, "b", null);
		seedStack(db, "grafana", '{"service":"web","port":80}');
		const exposure = db.$client.prepare(
			"insert into stack_exposure (stack_id, label, service, port, enabled, access, updated_at) values (?, 'shared', 'web', 80, ?, '{}', 1)",
		);
		exposure.run("a", 0);
		exposure.run("b", 1);
		// a machine already holds the label that the default of `grafana` would take
		db.$client
			.prepare(
				"insert into gateway_route (id, label, owner_kind, owner_ref, upstream, access, created_at, updated_at) values ('m', 'grafana', 'machine', 'u', '{}', '{}', 1, 1)",
			)
			.run();

		runMigrations(db);

		const labels = db.$client
			.prepare("select stack_id, label from stack_exposure order by stack_id")
			.all() as { stack_id: string; label: string }[];
		expect(labels.find((l) => l.stack_id === "b")?.label).toBe("shared");
		const a = labels.find((l) => l.stack_id === "a")?.label ?? "";
		expect(a).toMatch(/^shared-[0-9a-f]{6}$/);
		const g = labels.find((l) => l.stack_id === "grafana")?.label ?? "";
		expect(g).toMatch(/^grafana-[0-9a-f]{6}$/);
	});

	const routeOf = (db: ReturnType<typeof openDb>) =>
		db.$client.prepare(
			"insert into gateway_route (id, label, owner_kind, owner_ref, upstream, access, auth, created_at, updated_at) values (?, ?, 'stack', ?, '{}', ?, ?, 1, 1)",
		);

	test("a wizard-only stack that already serves a route keeps that route's label, auth and access (the live URL does not change)", () => {
		const db = before0027();
		seedStack(db, "wiz", '{"service":"web","port":80}');
		seedStack(db, "plain", '{"service":"web","port":80}');
		// the route of `wiz` has a label other than the stack name, `neo` auth and a narrower access
		routeOf(db).run("r-wiz", "portal", "wiz", '{"kind":"lan"}', "neo");
		// `plain` has no route: it gets the defaults
		runMigrations(db);

		const rows = db.$client
			.prepare(
				"select id, stack_id, label, auth, access from stack_exposure order by stack_id",
			)
			.all() as {
			id: string;
			stack_id: string;
			label: string;
			auth: string;
			access: string;
		}[];
		const plain = rows.find((r) => r.stack_id === "plain");
		const wiz = rows.find((r) => r.stack_id === "wiz");
		expect(wiz).toMatchObject({ label: "portal", auth: "neo" });
		expect(JSON.parse(wiz?.access ?? "")).toEqual({ kind: "lan" });
		expect(plain).toMatchObject({ label: "plain", auth: "none" });
		expect(JSON.parse(plain?.access ?? "")).toEqual({ kind: "any" });
		const slot = db.$client
			.prepare("select owner_slot from gateway_route where id = 'r-wiz'")
			.get();
		expect(slot).toEqual({ owner_slot: wiz?.id });
	});

	test("a duplicate label goes to the row whose stack holds the live route, whatever the row order; the others are renamed", () => {
		const db = before0027();
		// `early` (lower rowid) and `late` both have a row with label `x`; `late` is the one serving the route `x`
		seedStack(db, "early", null);
		seedStack(db, "late", '{"service":"web","port":80}');
		const exposure = db.$client.prepare(
			"insert into stack_exposure (stack_id, label, service, port, enabled, access, updated_at) values (?, 'x', 'web', 80, 1, '{\"kind\":\"any\"}', 1)",
		);
		exposure.run("early");
		// `late` was created with the wizard: no exposure row of its own, its deploy put the route `x`
		routeOf(db).run("r-late", "x", "late", '{"kind":"any"}', "none");

		runMigrations(db);

		const rows = db.$client
			.prepare("select id, stack_id, label from stack_exposure")
			.all() as { id: string; stack_id: string; label: string }[];
		const late = rows.find((r) => r.stack_id === "late");
		const early = rows.find((r) => r.stack_id === "early");
		expect(late?.label).toBe("x");
		expect(early?.label).toMatch(/^x-[0-9a-f]{6}$/);
		// the live route stays on its row, at its label
		expect(
			db.$client
				.prepare(
					"select label, owner_slot from gateway_route where id = 'r-late'",
				)
				.get(),
		).toEqual({ label: "x", owner_slot: late?.id });
	});

	test.each([
		["machine", "mmmmmmmm-1111-2222-3333-444444444444"],
		["app", "aaaaaaaaaaaa"],
		["vscode", "vvvvvvvv-1111-2222-3333-444444444444"],
	])(
		"an old name whose label a %s route holds is renamed, and the live route keeps its label (review N1)",
		(kind, ref) => {
			const db = before0027();
			seedStack(db, "media", null);
			db.$client
				.prepare(
					"insert into stack_exposure (stack_id, label, service, port, enabled, access, updated_at) values ('media', 'held', 'web', 80, 0, '{\"kind\":\"any\"}', 1)",
				)
				.run();
			db.$client
				.prepare(
					"insert into gateway_route (id, label, owner_kind, owner_ref, upstream, access, created_at, updated_at) values ('r-other', 'held', ?, ?, '{}', '{}', 1, 1)",
				)
				.run(kind, ref);

			runMigrations(db);

			const row = db.$client
				.prepare("select label from stack_exposure where stack_id = 'media'")
				.get() as { label: string };
			expect(row.label).toMatch(/^held-[0-9a-f]{6}$/);
			expect(
				db.$client
					.prepare("select label from gateway_route where id = 'r-other'")
					.get(),
			).toEqual({ label: "held" });
		},
	);

	test("an old name keeps its label when only a route of its own stack holds it", () => {
		const db = before0027();
		seedStack(db, "media", null);
		db.$client
			.prepare(
				"insert into stack_exposure (stack_id, label, service, port, enabled, access, updated_at) values ('media', 'mine', 'web', 80, 1, '{\"kind\":\"any\"}', 1)",
			)
			.run();
		routeOf(db).run("r-media", "mine", "media", '{"kind":"any"}', "none");

		runMigrations(db);

		expect(
			db.$client
				.prepare("select label from stack_exposure where stack_id = 'media'")
				.get(),
		).toEqual({ label: "mine" });
	});
});

describe("migration 0027_many_names: machine routes and public names", () => {
	const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
	const UP = (host: string, port: number, scheme = "http", tls = false) =>
		JSON.stringify({ host, port, scheme, tlsInsecure: tls });

	function before0027() {
		const dir = mkdtempSync(join(tmpdir(), "neo-before-0027c-"));
		cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
		const journal = JSON.parse(
			readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
		) as { entries: { idx: number; tag: string }[] };
		const entries = journal.entries.filter((e) => e.idx <= 26);
		mkdirSync(join(dir, "meta"));
		writeFileSync(
			join(dir, "meta", "_journal.json"),
			JSON.stringify({ ...journal, entries }),
		);
		for (const e of entries)
			copyFileSync(join(drizzleDir, `${e.tag}.sql`), join(dir, `${e.tag}.sql`));
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		migrate(db, { migrationsFolder: dir });
		return db;
	}

	const route = (db: ReturnType<typeof openDb>) =>
		db.$client.prepare(
			"insert into gateway_route (id, label, owner_kind, owner_ref, upstream, access, created_at, updated_at) values (?, ?, ?, ?, ?, '{}', 1, 1)",
		);
	const name = (db: ReturnType<typeof openDb>) =>
		db.$client.prepare(
			"insert into public_hostname (id, stack_id, machine_id, kind, hostname, zone, service, port, access, enabled, dns_state, created_at) values (?, ?, ?, ?, ?, 'example.test', ?, ?, '{\"mode\":\"public\"}', 1, 'ok', 1)",
		);

	test("every machine route gets its own 12-hex slot; stack and other routes are not given one by this part", () => {
		const db = before0027();
		const r = route(db);
		r.run("r1", "vm-a", "machine", "uuid-a", UP("192.168.122.50", 3000));
		r.run("r2", "vm-b", "machine", "uuid-b", UP("192.168.122.51", 3001));
		r.run("r3", "panel", "panel", "neo", "{}");

		runMigrations(db);

		const rows = db.$client
			.prepare("select id, owner_slot from gateway_route order by id")
			.all() as { id: string; owner_slot: string }[];
		expect(rows[0]?.owner_slot).toMatch(/^[0-9a-f]{12}$/);
		expect(rows[1]?.owner_slot).toMatch(/^[0-9a-f]{12}$/);
		expect(rows[0]?.owner_slot).not.toBe(rows[1]?.owner_slot);
		expect(rows[2]).toEqual({ id: "r3", owner_slot: "" });
	});

	test("a machine's public name copies the target of the web address it followed; one without a route keeps null columns", () => {
		const db = before0027();
		const r = route(db);
		r.run(
			"r1",
			"vm-a",
			"machine",
			"uuid-a",
			UP("192.168.122.50", 8443, "https", true),
		);
		r.run("r2", "vm-b", "machine", "uuid-b", UP("192.168.122.51", 3001));
		const n = name(db);
		n.run("h1", null, "uuid-a", "machine", "a.example.test", null, null);
		n.run("h2", null, "uuid-a", "machine", "a2.example.test", null, null);
		n.run("h3", null, "uuid-b", "machine", "b.example.test", null, null);
		n.run("h4", null, "uuid-gone", "machine", "gone.example.test", null, null);
		n.run("h5", "stack-1", null, "stack", "s.example.test", "web", 80);

		runMigrations(db);

		const rows = db.$client
			.prepare(
				"select id, port, service, machine_host, machine_scheme, machine_tls_insecure from public_hostname order by id",
			)
			.all();
		expect(rows).toEqual([
			{
				id: "h1",
				port: 8443,
				service: null,
				machine_host: "192.168.122.50",
				machine_scheme: "https",
				machine_tls_insecure: 1,
			},
			{
				id: "h2",
				port: 8443,
				service: null,
				machine_host: "192.168.122.50",
				machine_scheme: "https",
				machine_tls_insecure: 1,
			},
			{
				id: "h3",
				port: 3001,
				service: null,
				machine_host: "192.168.122.51",
				machine_scheme: "http",
				machine_tls_insecure: 0,
			},
			{
				id: "h4",
				port: null,
				service: null,
				machine_host: null,
				machine_scheme: null,
				machine_tls_insecure: null,
			},
			{
				id: "h5",
				port: 80,
				service: "web",
				machine_host: null,
				machine_scheme: null,
				machine_tls_insecure: null,
			},
		]);
	});
});

describe("migration 0011_machine_stopped", () => {
	test("adds a nullable stopped_at to machine_runtime and keeps the rows", () => {
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		runMigrations(db);
		db.$client
			.prepare("insert into machine_runtime (uuid, started_at) values ('u', 5)")
			.run();
		expect(
			db.$client
				.prepare("select stopped_at from machine_runtime")
				.pluck()
				.get(),
		).toBeNull();
		const column = db.$client
			.prepare(
				"select [notnull] from pragma_table_info('machine_runtime') where name = 'stopped_at'",
			)
			.pluck()
			.get();
		expect(column).toBe(0);
	});
});

describe("migration 0019_docker_backups", () => {
	test("adds the Docker backup tables, idempotently", () => {
		const db = freshDb();
		runMigrations(db);
		runMigrations(db);
		const tables = db.$client
			.prepare("select name from sqlite_master where type = 'table'")
			.pluck()
			.all();
		expect(tables).toEqual(
			expect.arrayContaining(["backup_stack", "docker_backup_run"]),
		);
		db.$client
			.prepare(
				"insert into docker_backup_run (id, job_id, kind, at, result) values ('r1', 'job1', 'maintain', 1, 'running')",
			)
			.run();
		expect(
			db.$client
				.prepare("select stack_id from docker_backup_run where id = 'r1'")
				.pluck()
				.get(),
		).toBeNull();
	});
});

describe("migration 0020_service_auth", () => {
	const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));

	test("a route and an exposure from before are `none`; the column accepts only the value the code writes", () => {
		// The head minus 0020: what a database of the previous release has been through.
		const dir = mkdtempSync(join(tmpdir(), "neo-before-0020-"));
		cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
		const journal = JSON.parse(
			readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
		) as { entries: { idx: number; tag: string }[] };
		const entries = journal.entries.filter((e) => e.idx <= 19);
		mkdirSync(join(dir, "meta"));
		writeFileSync(
			join(dir, "meta", "_journal.json"),
			JSON.stringify({ ...journal, entries }),
		);
		for (const e of entries)
			copyFileSync(join(drizzleDir, `${e.tag}.sql`), join(dir, `${e.tag}.sql`));
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		migrate(db, { migrationsFolder: dir });
		db.$client
			.prepare(
				"insert into gateway_route (id, label, owner_kind, owner_ref, upstream, access, created_at, updated_at) values ('a', 'grafana', 'stack', 'grafana', '{}', '{}', 1, 1)",
			)
			.run();
		db.$client
			.prepare(
				"insert into stack_exposure (stack_id, label, service, port, enabled, access, updated_at) values ('grafana', 'grafana', 'web', 80, 1, '{}', 1)",
			)
			.run();

		runMigrations(db);
		runMigrations(db);
		expect(
			db.$client.prepare("select auth from gateway_route").pluck().all(),
		).toEqual(["none"]);
		expect(
			db.$client.prepare("select auth from stack_exposure").pluck().all(),
		).toEqual(["none"]);
		// the owner kind of a custom app needs no schema change
		db.$client
			.prepare(
				"insert into gateway_route (id, label, owner_kind, owner_ref, upstream, access, auth, created_at, updated_at) values ('b', 'nas', 'app', 'abcdefghijkl', '{}', '{}', 'neo', 1, 1)",
			)
			.run();
		expect(
			db.$client
				.prepare("select auth from gateway_route where id = 'b'")
				.pluck()
				.get(),
		).toBe("neo");
	});
});

describe("migration 0021_desktop_app", () => {
	const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));

	test("a database from before has no custom apps, the table is created once and rows keep their JSON icon", () => {
		const dir = mkdtempSync(join(tmpdir(), "neo-before-0021-"));
		cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
		const journal = JSON.parse(
			readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
		) as { entries: { idx: number; tag: string }[] };
		const entries = journal.entries.filter((e) => e.idx <= 20);
		mkdirSync(join(dir, "meta"));
		writeFileSync(
			join(dir, "meta", "_journal.json"),
			JSON.stringify({ ...journal, entries }),
		);
		for (const e of entries)
			copyFileSync(join(drizzleDir, `${e.tag}.sql`), join(dir, `${e.tag}.sql`));
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		migrate(db, { migrationsFolder: dir });
		expect(
			db.$client
				.prepare(
					"select count(*) from sqlite_master where name = 'desktop_app'",
				)
				.pluck()
				.get(),
		).toBe(0);

		runMigrations(db);
		runMigrations(db);
		db.$client
			.prepare(
				"insert into desktop_app (id, title, url, icon, route_id, created_at, updated_at) values ('abcdefghijkl', 'NAS', 'http://192.168.1.50:5000', '{\"kind\":\"builtin\",\"name\":\"globe\"}', null, 1, 1)",
			)
			.run();
		expect(
			db.$client.prepare("select title, route_id from desktop_app").get(),
		).toEqual({ title: "NAS", route_id: null });
		// the id is the primary key
		expect(() =>
			db.$client
				.prepare(
					"insert into desktop_app (id, title, url, icon, created_at, updated_at) values ('abcdefghijkl', 'x', 'http://a.b', '{}', 1, 1)",
				)
				.run(),
		).toThrow();
	});
});

describe("migration 0026_public_hostname_machine", () => {
	const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));

	test("existing public names keep their rows and get an empty machine_id", () => {
		const dir = mkdtempSync(join(tmpdir(), "neo-before-0026-"));
		cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
		const journal = JSON.parse(
			readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
		) as { entries: { idx: number; tag: string }[] };
		const entries = journal.entries.filter((e) => e.idx <= 25);
		mkdirSync(join(dir, "meta"));
		writeFileSync(
			join(dir, "meta", "_journal.json"),
			JSON.stringify({ ...journal, entries }),
		);
		for (const e of entries)
			copyFileSync(join(drizzleDir, `${e.tag}.sql`), join(dir, `${e.tag}.sql`));
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		migrate(db, { migrationsFolder: dir });
		const columns = () =>
			db.$client
				.prepare("select name from pragma_table_info('public_hostname')")
				.pluck()
				.all();
		expect(columns()).not.toContain("machine_id");
		db.$client
			.prepare(
				"insert into public_hostname (id, stack_id, kind, hostname, zone, service, port, access, created_at) values ('h1', 'abcdefghijkl', 'stack', 'blog.example.test', 'example.test', 'web', 80, '{\"mode\":\"public\"}', 1)",
			)
			.run();

		runMigrations(db);
		runMigrations(db);
		expect(columns()).toContain("machine_id");
		expect(
			db.$client
				.prepare("select stack_id, machine_id from public_hostname")
				.get(),
		).toEqual({ stack_id: "abcdefghijkl", machine_id: null });
	});
});

describe("migration 0023_notes", () => {
	const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));

	test("a database from before has no notes, the tables are created once and a delete cascades", () => {
		const dir = mkdtempSync(join(tmpdir(), "neo-before-0023-"));
		cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
		const journal = JSON.parse(
			readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
		) as { entries: { idx: number; tag: string }[] };
		const entries = journal.entries.filter((e) => e.idx <= 21);
		mkdirSync(join(dir, "meta"));
		writeFileSync(
			join(dir, "meta", "_journal.json"),
			JSON.stringify({ ...journal, entries }),
		);
		for (const e of entries)
			copyFileSync(join(drizzleDir, `${e.tag}.sql`), join(dir, `${e.tag}.sql`));
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		migrate(db, { migrationsFolder: dir });
		const tables = () =>
			db.$client
				.prepare(
					"select name from sqlite_master where type = 'table' and name like 'note%' order by name",
				)
				.pluck()
				.all();
		expect(tables()).toEqual([]);

		runMigrations(db);
		runMigrations(db);
		// 0023 makes the four note tables, 0024 (Notes N2) adds note_file, 0025 the tombstones, 0099 the width of a page,
		// 0141 the versions, 0142 the databases,
		// 0144 what each page names.
		expect(tables()).toEqual([
			"note",
			"note_database",
			"note_database_request",
			"note_database_version",
			"note_deleted",
			"note_entry",
			"note_entry_change",
			"note_file",
			"note_last_edit",
			"note_mention",
			"note_mention_page",
			"note_snapshot",
			"note_tag",
			"note_update",
			"note_version",
			"note_version_removed",
			"note_view",
		]);

		const run = (sql: string) => db.$client.prepare(sql).run();
		run(
			"insert into note (id, parent_id, kind, title, sort, created_at, updated_at) values ('aaaaaaaaaaaa', null, 'folder', 'F', 0, 1, 1)",
		);
		run(
			"insert into note (id, parent_id, kind, title, sort, created_at, updated_at) values ('bbbbbbbbbbbb', 'aaaaaaaaaaaa', 'page', 'P', 0, 1, 1)",
		);
		run("insert into note_tag (note_id, tag) values ('bbbbbbbbbbbb', 'x')");
		run(
			"insert into note_update (note_id, seq, bytes) values ('bbbbbbbbbbbb', 1, x'00')",
		);
		run(
			"insert into note_snapshot (note_id, bytes, up_to_seq) values ('bbbbbbbbbbbb', x'00', 0)",
		);
		// the page needs its folder, and a second update with the same seq is refused
		expect(() =>
			run(
				"insert into note (id, parent_id, kind, title, sort, created_at, updated_at) values ('cccccccccccc', 'zzzzzzzzzzzz', 'page', 'P', 0, 1, 1)",
			),
		).toThrow();
		expect(() =>
			run(
				"insert into note_update (note_id, seq, bytes) values ('bbbbbbbbbbbb', 1, x'01')",
			),
		).toThrow();
		run("delete from note where id = 'aaaaaaaaaaaa'");
		for (const table of ["note", "note_tag", "note_update", "note_snapshot"]) {
			expect(
				db.$client.prepare(`select count(*) from ${table}`).pluck().get(),
				table,
			).toBe(0);
		}
	});
});

describe("upgrade from a phase 2 database (final review I-2)", () => {
	const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));

	/** The migrations 0000 to 0008 only: what a database of the phase 2 release (main) has been through. */
	function phase2Folder() {
		const dir = mkdtempSync(join(tmpdir(), "neo-phase2-migrations-"));
		cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
		const journal = JSON.parse(
			readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
		) as { entries: { idx: number; tag: string }[] };
		const entries = journal.entries.filter((entry) => entry.idx <= 8);
		expect(entries).toHaveLength(9);
		mkdirSync(join(dir, "meta"));
		writeFileSync(
			join(dir, "meta", "_journal.json"),
			JSON.stringify({ ...journal, entries }),
		);
		for (const entry of entries)
			copyFileSync(
				join(drizzleDir, `${entry.tag}.sql`),
				join(dir, `${entry.tag}.sql`),
			);
		return dir;
	}

	test("rows of every phase 2 table survive the migrations 0009 to the head unchanged", () => {
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		migrate(db, { migrationsFolder: phase2Folder() });
		const sql = db.$client;
		expect(
			sql.prepare("select count(*) from __drizzle_migrations").pluck().get(),
		).toBe(9);

		const rows = [
			"insert into audit (ts, actor, action, target, ip, detail) values (1700000000000, 'owner-1', 'login', null, '10.0.0.5', '{\"ok\":true}')",
			"insert into job (id, kind, state, progress, message, created_at, updated_at, target, steps, result, params, runner) values ('abcdef012345', 'machine.create', 'succeeded', 100, 'done', 1, 2, 'vm1', '[]', '{}', '{\"a\":1}', 'in-process')",
			"insert into metric_sample (ts, kind, value) values (1700000000000, 'cpu', '12.5')",
			"insert into owner (id, password_hash, totp_secret_enc, created_at, totp_enabled_at, totp_pending_enc, totp_last_step) values ('owner-1', '$argon2id$x', 'enc', 5, 6, null, 7)",
			// Already revoked: migration 0059 ends every live session (signin-migration.test.ts), which this row-for-row check must not see.
			"insert into session (id, token_hash, owner_id, created_at, last_seen_at, expires_at, ip, user_agent, revoked_at, last_login_at) values ('s1', 'th1', 'owner-1', 1, 2, 3, '10.0.0.5', 'agent', 77, 4)",
			"insert into setting (key, value, updated_at) values ('network', '{\"bridge\":\"br0\"}', 9)",
			"insert into ssh_key (id, name, public_key, private_key_enc, fingerprint, is_default, created_at, last_used_at) values ('k1', 'main', 'ssh-ed25519 AAAA', 'enc', 'SHA256:x', 1, 1, 2)",
			"insert into terminal_session (id, name, target, user, cwd, created_at, last_activity_at, pane_command, scrollback_lines, state) values ('t1', 'work', 'host', 'user', '/home/user', 1, 2, null, 5000, 'running')",
			"insert into terminal_attachment (session_id, device_id, device_label, device_kind, role, attached_at, last_seen_at) values ('t1', 'd1', 'laptop', 'desktop', 'writer', 1, 2)",
			"insert into known_host (host, port, key_type, fingerprint, public_key, first_seen_at) values ('10.0.0.9', 22, 'ssh-ed25519', 'SHA256:y', 'AAAA', 1)",
			"insert into totp_recovery_code (id, owner_id, code_hash, used_at) values ('c1', 'owner-1', 'hash1', null)",
			"insert into iso_upload (id, name, size_bytes, received_bytes, created_at, updated_at, state) values ('u1', 'debian.iso', 100, 50, 1, 2, 'open')",
			"insert into machine_event (uuid, ts, level, source, message) values ('uuid-1', 1, 'info', 'libvirt', 'started')",
			"insert into machine_runtime (uuid, started_at) values ('uuid-1', 5)",
			"insert into vm_terminal_target (machine_uuid, machine_name, user, port, enrolled_at, host_key_alias) values ('uuid-1', 'vm1', 'user', 22, 3, 'neo-vm-vm1')",
		];
		for (const statement of rows) sql.prepare(statement).run();

		const tables = sql
			.prepare(
				"select name from sqlite_master where type = 'table' and name not like 'sqlite_%' and name != '__drizzle_migrations' order by name",
			)
			.pluck()
			.all() as string[];
		expect(tables).toHaveLength(rows.length);
		const columnsOf = (table: string) =>
			(
				sql
					.prepare(`select name from pragma_table_info('${table}')`)
					.pluck()
					.all() as string[]
			)
				.map((c) => `"${c}"`)
				.join(", ");
		const dump = (table: string, columns: string) =>
			sql.prepare(`select ${columns} from "${table}" order by rowid`).all();
		const before = new Map(
			tables.map((table) => {
				const columns = columnsOf(table);
				return [table, { columns, rows: dump(table, columns) }] as const;
			}),
		);

		runMigrations(db);

		const journal = JSON.parse(
			readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
		) as { entries: unknown[] };
		expect(
			sql.prepare("select count(*) from __drizzle_migrations").pluck().get(),
		).toBe(journal.entries.length);
		for (const [table, { columns, rows: kept }] of before) {
			expect(kept.length, table).toBeGreaterThan(0);
			expect(dump(table, columns), table).toEqual(
				// an owner from before is told once that the home network takes approvals from devices
				table === "setting" ? [...kept, KEEP_SINCE, DEVICES_NOTE] : kept,
			);
		}
		// The new tables exist, empty, next to the old ones.
		for (const table of ["gateway_route", "stack", "nas_mount", "registry"])
			expect(
				sql.prepare(`select count(*) from "${table}"`).pluck().get(),
				table,
			).toBe(0);
		expect(sql.pragma("foreign_key_check")).toEqual([]);
		expect(sql.pragma("integrity_check", { simple: true })).toBe("ok");
	});
});

describe("migration 0030_neo_update: update history and the upload slot", () => {
	const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));

	/** A database as it is before 0030: every migration of the journal with idx below 30 (0000 to 0029). */
	function before0030() {
		const dir = mkdtempSync(join(tmpdir(), "neo-before-0030-"));
		cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
		const journal = JSON.parse(
			readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
		) as { entries: { idx: number; tag: string }[] };
		const entries = journal.entries.filter((e) => e.idx < 30);
		mkdirSync(join(dir, "meta"));
		writeFileSync(
			join(dir, "meta", "_journal.json"),
			JSON.stringify({ ...journal, entries }),
		);
		for (const e of entries)
			copyFileSync(join(drizzleDir, `${e.tag}.sql`), join(dir, `${e.tag}.sql`));
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		migrate(db, { migrationsFolder: dir });
		return db;
	}
	const tables = (db: ReturnType<typeof openDb>) =>
		db.$client
			.prepare("select name from sqlite_master where type = 'table'")
			.pluck()
			.all() as string[];

	test("an existing database gains the two tables, keeps its rows, and a rerun changes nothing", () => {
		const db = before0030();
		expect(tables(db)).not.toContain("neo_update");
		db.$client
			.prepare(
				"insert into setting (key, value, updated_at) values ('keep', 'me', 1)",
			)
			.run();
		runMigrations(db);
		expect(tables(db)).toEqual(
			expect.arrayContaining(["neo_update", "neo_update_upload"]),
		);
		const run = db.$client.prepare(
			"insert into neo_update (id, kind, from_version, to_version, state, from_migrations, to_migrations, actor, started_at) values (?, 'update', 'a', 'b', 'preparing', 28, 31, 'owner', 1)",
		);
		run.run("0123456789abcdef");
		runMigrations(db);
		runMigrations(db);
		expect(
			db.$client.prepare("select count(*) from neo_update").pluck().get(),
		).toBe(1);
		expect(
			db.$client
				.prepare("select value from setting where key = 'keep'")
				.pluck()
				.get(),
		).toBe("me");
	});

	test("the migration SQL can be run again on a database that already has the tables", () => {
		const db = freshDb();
		const sql = readFileSync(
			join(drizzleDir, "0030_neo_update.sql"),
			"utf8",
		).split("--> statement-breakpoint");
		for (const statement of sql) db.$client.exec(statement);
		for (const statement of sql) db.$client.exec(statement);
		expect(tables(db)).toEqual(
			expect.arrayContaining(["neo_update", "neo_update_upload"]),
		);
	});

	test("the history is read newest first through the started_at index", () => {
		const db = freshDb();
		expect(
			db.$client
				.prepare("select name from pragma_index_list('neo_update')")
				.pluck()
				.all(),
		).toContain("neo_update_started_idx");
	});
});

describe("wave 2 on a database at exactly 0027 (what the NUC has today)", () => {
	const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
	const MAIN_LAST_WHEN = 1793500027000;
	const NEW_TABLES = [
		"apt_run",
		"stack_image_policy",
		"image_policy_run",
		"neo_update",
		"neo_update_upload",
		"activity_sample",
		"activity_event",
		"connectivity_target",
		"connectivity_result",
		"connectivity_outage",
		"activity_metric",
	];

	test("every entry newer than 0027 has a `when` after main's last one, and `when` strictly increases", () => {
		const journal = JSON.parse(
			readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
		) as { entries: { tag: string; when: number }[] };
		for (const [i, e] of journal.entries.entries()) {
			if (e.tag.slice(0, 4) > "0027")
				expect(e.when, e.tag).toBeGreaterThan(MAIN_LAST_WHEN);
			const before = journal.entries[i - 1];
			if (before) expect(e.when, e.tag).toBeGreaterThan(before.when);
		}
	});

	test("the state-encryption migrations 0054 to 0056 come after main's 0052_media and 0053_drop with a larger `when`, and every idx is its position (a database that has 0053 applies them)", () => {
		const journal = JSON.parse(
			readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
		) as { entries: { idx: number; tag: string; when: number }[] };
		for (const [i, e] of journal.entries.entries()) expect(e.idx).toBe(i);
		const when = (tag: string) =>
			journal.entries.find((e) => e.tag === tag)?.when ?? 0;
		expect(when("0053_drop")).toBeGreaterThanOrEqual(1793500053000);
		expect(when("0054_unlock_attempts")).toBeGreaterThan(when("0053_drop"));
		expect(when("0055_vm_backup_restic")).toBeGreaterThan(
			when("0054_unlock_attempts"),
		);
		expect(when("0056_vm_backup_repo_dir")).toBeGreaterThan(
			when("0055_vm_backup_restic"),
		);
		// 0056 was the last of this group; later migrations (0057 and on) follow it, each with its own test
		expect(journal.entries[52]?.tag).toBe("0056_vm_backup_repo_dir");
		for (const tag of [
			"0054_unlock_attempts",
			"0055_vm_backup_restic",
			"0056_vm_backup_repo_dir",
		])
			expect(existsSync(join(drizzleDir, `${tag}.sql`))).toBe(true);
		for (const old of [
			"0049_unlock_attempts",
			"0050_vm_backup_restic",
			"0051_vm_backup_repo_dir",
		])
			expect(journal.entries.map((e) => e.tag)).not.toContain(old);
	});

	test("the real migrator applies every later migration, keeps the old rows, creates the eleven new tables and is repeatable", () => {
		const dir = mkdtempSync(join(tmpdir(), "neo-at-0027-"));
		cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
		const journal = JSON.parse(
			readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
		) as { entries: { tag: string; when: number }[] };
		const old = journal.entries.filter((e) => e.tag.slice(0, 4) <= "0027");
		expect(old.at(-1)?.when).toBe(MAIN_LAST_WHEN);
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
		const sql = db.$client;
		const names = () =>
			sql
				.prepare("select name from sqlite_master where type = 'table'")
				.pluck()
				.all() as string[];
		for (const table of NEW_TABLES) expect(names()).not.toContain(table);
		sql
			.prepare(
				"insert into setting (key, value, updated_at) values ('keep', '\"me\"', 1), ('features.note', '[1,2]', 2)",
			)
			.run();
		sql
			.prepare(
				"insert into audit (ts, actor, action, target) values (5, 'owner', 'stack.deploy', 'web')",
			)
			.run();
		const dump = () => ({
			setting: sql.prepare("select * from setting order by key").all(),
			audit: sql.prepare("select * from audit order by id").all(),
		});
		const kept = dump();
		expect(kept.setting).toHaveLength(2);

		runMigrations(db);

		for (const table of NEW_TABLES) expect(names()).toContain(table);
		expect(
			sql.prepare("select count(*) from __drizzle_migrations").pluck().get(),
		).toBe(journal.entries.length);
		expect(journal.entries.length).toBeGreaterThanOrEqual(38);
		// 0092 gave the audit rows the box they are about: none for what was there before
		const migrated = {
			setting: [KEEP_SINCE, ...kept.setting],
			audit: kept.audit.map((row) => ({ ...(row as object), box: null })),
		};
		const after = dump();
		expect(after).toEqual(migrated);
		expect(sql.pragma("integrity_check", { simple: true })).toBe("ok");
		expect(sql.pragma("foreign_key_check")).toEqual([]);

		runMigrations(db);
		runMigrations(db);
		expect(
			sql.prepare("select count(*) from __drizzle_migrations").pluck().get(),
		).toBe(journal.entries.length);
		expect(dump()).toEqual(after);
	});
});

describe("migration 0037_activity_metric: the hardware metric table", () => {
	const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
	const journal = () =>
		JSON.parse(
			readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
		) as { entries: { idx: number; tag: string; when: number }[] };

	test("is in the journal right after 0036 with a later `when`, and idx is its position", () => {
		const { entries } = journal();
		const at = entries.findIndex((e) => e.tag === "0037_activity_metric");
		expect(at).toBeGreaterThan(0);
		expect(entries[at - 1]?.tag).toBe("0036_connectivity_outage");
		expect(entries[at]?.idx).toBe(at);
		expect(entries[at]?.when).toBeGreaterThan(entries[at - 1]?.when ?? 0);
	});

	test("a database at exactly 0036, with rows in it, takes 0037 and keeps its rows; rerunning changes nothing", () => {
		const dir = mkdtempSync(join(tmpdir(), "neo-at-0036-"));
		cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
		const all = journal();
		const old = all.entries.filter((e) => e.tag.slice(0, 4) <= "0036");
		mkdirSync(join(dir, "meta"));
		writeFileSync(
			join(dir, "meta", "_journal.json"),
			JSON.stringify({ ...all, entries: old }),
		);
		for (const e of old)
			copyFileSync(join(drizzleDir, `${e.tag}.sql`), join(dir, `${e.tag}.sql`));
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		migrate(db, { migrationsFolder: dir });
		const sql = db.$client;
		const tables = () =>
			sql
				.prepare("select name from sqlite_master where type = 'table'")
				.pluck()
				.all() as string[];
		expect(tables()).not.toContain("activity_metric");
		sql
			.prepare(
				"insert into activity_sample (ts, tier, kind, key, cpu_pct) values (1, 'm1', 'host', 'host', 12.5)",
			)
			.run();
		sql
			.prepare(
				"insert into setting (key, value, updated_at) values ('keep', '\"me\"', 1)",
			)
			.run();
		const dump = () => ({
			sample: sql.prepare("select * from activity_sample").all(),
			setting: sql.prepare("select * from setting").all(),
		});
		const kept = dump();

		runMigrations(db);
		const after = dump();
		runMigrations(db);

		expect(tables()).toContain("activity_metric");
		expect(after).toEqual({ ...kept, setting: [...kept.setting, KEEP_SINCE] });
		expect(dump()).toEqual(after);
		expect(
			sql.prepare("select count(*) from __drizzle_migrations").pluck().get(),
		).toBe(all.entries.length);
		expect(sql.pragma("integrity_check", { simple: true })).toBe("ok");
	});

	test("the columns, and the unique index on (series, tier, at) refuses a second row", () => {
		const db = freshDb();
		expect(
			db.$client
				.prepare(
					"select name from pragma_table_info('activity_metric') order by cid",
				)
				.pluck()
				.all(),
		).toEqual(["series", "tier", "at", "value"]);
		const insert = db.$client.prepare(
			"insert into activity_metric (series, tier, at, value) values (?, ?, ?, ?)",
		);
		insert.run("cpu.temp.tctl", "m1", 100, 55.5);
		insert.run("cpu.temp.tctl", "m5", 100, 55.5);
		insert.run("cpu.temp.tctl", "m1", 101, 55.5);
		expect(() => insert.run("cpu.temp.tctl", "m1", 100, 1)).toThrow(/UNIQUE/);
		expect(
			db.$client
				.prepare(
					"select name from pragma_index_list('activity_metric') order by name",
				)
				.pluck()
				.all(),
		).toEqual([
			"activity_metric_series_tier_at_unique",
			"activity_metric_tier_at_idx",
		]);
	});
});
