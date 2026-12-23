import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	container,
	install,
	ok,
	releaseTarball,
	removeNeo,
	run,
	sh,
	skipRealHost,
} from "./helpers.js";
import { PASSWORD } from "./neo-host.js";
import { Api } from "./vm-api.js";

// The upgrade of a host that runs an earlier release (one without device approval and without the newer tables) to this build with
// install.sh, on a database that holds rows, and the manual rollback back to it. It needs the tarball of that earlier release:
// build it from a checkout of the earlier release with `NEO_RELEASE_ARCH=arm64 bash install/release/build.sh` and run with
// NEO_UPGRADE_FROM_TARBALL=<path of dist-release/neo-<version>-linux-arm64.tar.gz>. Without the variable the whole file is
// skipped, and the name of the skipped group says why. A path that is given and is wrong fails the file (it is not a skip).
// Not covered: a deployed stack (the stack here is created but not deployed), a real reboot, the browser update.
const fromTarball = process.env.NEO_UPGRADE_FROM_TARBALL ?? "";
const skipUpgrade =
	fromTarball === ""
		? "NEO_UPGRADE_FROM_TARBALL is not set (the tarball of an earlier release is needed)"
		: null;
const remote = `/var/tmp/neo-upgrade-main-${process.pid}`;
const STACK = "neo-t-upgrade";
const NOTE = "Upgrade probe";
const SETTING_KEY = "wave2.upgrade.probe";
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
];
const DB = "/var/lib/neo/neo.db";
const NODE = "/opt/neo/node/bin/node";

// The database is opened by neo's own user, so that no root-owned -wal or -shm is left for the service to trip over.
const SQL_ROWS = `const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(process.argv[1]);console.log(JSON.stringify(db.prepare(process.argv[2]).all()))`;
const SQL_EXEC = `const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(process.argv[1]);db.exec(process.argv[2])`;
const SNAPSHOT = `const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(process.argv[1]);const out={};for(const t of db.prepare("select name from sqlite_master where type='table'").all()){if(t.name.startsWith('sqlite_')||t.name.startsWith('__drizzle'))continue;out[t.name]=db.prepare('select count(*) as n from "'+t.name+'"').get().n}console.log(JSON.stringify(out))`;

function rows<T>(sql: string): T[] {
	const out = ok(
		[NODE, "--no-warnings", "-e", SQL_ROWS, DB, sql],
		"neo",
	).trim();
	return JSON.parse(out.split("\n").at(-1) ?? "[]") as T[];
}

function exec(sql: string) {
	ok([NODE, "--no-warnings", "-e", SQL_EXEC, DB, sql], "neo");
}

function snapshot(): Record<string, number> {
	const out = ok([NODE, "--no-warnings", "-e", SNAPSHOT, DB], "neo").trim();
	return JSON.parse(out.split("\n").at(-1) ?? "{}") as Record<string, number>;
}

const envFeatures = () => sh("grep '^NEO_FEATURES=' /etc/neo/neo.env").trim();

describe.skipIf(skipRealHost || skipUpgrade !== null)(
	skipUpgrade === null
		? "upgrade from an earlier release to this build, and the manual rollback"
		: `upgrade from an earlier release to this build (skipped: ${skipUpgrade})`,
	() => {
		const work: string[] = [];
		let oldVersion = "";
		let newVersion = "";
		let api = new Api();
		let before: Record<string, number> = {};
		let oldFeatures = "";
		let migrationsBefore = 0;
		// the migrations of the new build: the entries of its drizzle journal
		let newMigrations = 0;

		const unpack = (tarball: string, into: string) => {
			const dir = mkdtempSync(join(tmpdir(), "neo-upgrade-main-"));
			work.push(dir);
			execFileSync("tar", ["-xzf", tarball, "-C", dir]);
			ok(["mkdir", "-p", `${remote}/${into}`]);
			execFileSync("docker", [
				"cp",
				`${dir}/.`,
				`${container}:${remote}/${into}/`,
			]);
			return readFileSync(join(dir, "neo", "VERSION"), "utf8").trim();
		};

		const mainPid = () => sh("systemctl show -p MainPID --value neo").trim();

		beforeAll(() => {
			expect(existsSync(fromTarball), `${fromTarball} is not there`).toBe(true);
			expect(statSync(fromTarball).size).toBeGreaterThan(1_000_000);
			removeNeo();
			oldVersion = unpack(fromTarball, "old");
			newVersion = unpack(releaseTarball(), "new");
			expect(oldVersion).not.toBe(newVersion);
			// unpack() pushed the directory of the new release last
			newMigrations = (
				JSON.parse(
					readFileSync(
						join(
							work.at(-1) ?? "",
							"neo",
							"app",
							"drizzle",
							"meta",
							"_journal.json",
						),
						"utf8",
					),
				) as { entries: unknown[] }
			).entries.length;
			expect(newMigrations).toBeGreaterThan(36);
		}, 20 * 60_000);

		afterAll(() => {
			run([
				"bash",
				`${remote}/new/neo/install/uninstall.sh`,
				"--purge-data",
				"--yes",
			]);
			removeNeo();
			run(["rm", "-rf", remote, "/etc/polkit-1/rules.d/50-neo-jobs.rules"]);
			run(["systemctl", "restart", "polkit.service"]);
			for (const dir of work) rmSync(dir, { recursive: true, force: true });
		}, 10 * 60_000);

		it(
			"installs the pre-wave release and puts rows into its database",
			async () => {
				const r = install(`${remote}/old`);
				expect(r.status, `${r.err}\n${r.out}`).toBe(0);
				expect(sh("readlink /opt/neo/current").trim()).toBe(
					`releases/${oldVersion}`,
				);
				api = new Api();
				// the earlier release has no device approval: it answers with a session at once
				api.signIn(r.out, PASSWORD, { expectApproval: false });
				await api.waitHealthy();
				oldFeatures = envFeatures();
				// the pre-wave default: the Notes era's list, without the two names of this wave
				expect(oldFeatures).toContain(",notes");
				expect(oldFeatures).not.toContain("updates");
				expect(oldFeatures).not.toContain("activity");

				api.do("stacks.create", {
					opId: api.opId(),
					name: STACK,
					source: { kind: "inline" },
					compose:
						"services:\n  web:\n    image: busybox:1.37\n    command: sleep 3600\n",
					tags: [],
					description: "kept through the upgrade",
					env: [],
					internal: null,
					publicHostname: null,
					deploy: false,
				});
				api.do("notes.create", { parentId: null, kind: "page", title: NOTE });

				// a plain settings row, written with neo stopped
				sh("systemctl stop neo.service");
				exec(
					`insert into setting (key, value, updated_at) values ('${SETTING_KEY}', '"kept"', 1)`,
				);
				sh("systemctl start neo.service");
				await api.waitHealthy();
				api.login(PASSWORD, { expectApproval: false });

				expect(JSON.stringify(api.query("stacks.list"))).toContain(STACK);
				expect(JSON.stringify(api.query("notes.tree"))).toContain(NOTE);
				before = snapshot();
				expect(before.stack).toBeGreaterThanOrEqual(1);
				expect(before.setting).toBeGreaterThanOrEqual(1);
				migrationsBefore = rows<{ n: number }>(
					"select count(*) as n from __drizzle_migrations",
				)[0].n;
				expect(migrationsBefore).toBe(28);
				for (const t of NEW_TABLES) expect(before).not.toHaveProperty(t);
			},
			25 * 60_000,
		);

		it(
			"an upgrade with install.sh migrates the rows, gains the two features and passes verify.sh",
			async () => {
				const pid = mainPid();
				const r = install(`${remote}/new`);
				expect(r.status, `${r.err}\n${r.out}`).toBe(0);
				expect(sh("readlink /opt/neo/current").trim()).toBe(
					`releases/${newVersion}`,
				);
				expect(mainPid()).not.toBe(pid);
				const api2 = new Api();
				await api2.waitHealthy();
				expect(ok(["curl", "-fsS", "http://127.0.0.1:8080/healthz"])).toContain(
					`"version":"${newVersion}"`,
				);

				// the features: the Notes-era list is replaced, and the names of the waves are the last ones
				expect(envFeatures()).toMatch(
					/,notes,updates,activity,assistant,terminal\.servers$/,
				);

				// the database: every migration of this build, the new tables, every old table kept with at least its rows, a sound file
				expect(
					rows<{ n: number }>(
						"select count(*) as n from __drizzle_migrations",
					)[0].n,
				).toBe(newMigrations);
				const after = snapshot();
				for (const t of NEW_TABLES) expect(after).toHaveProperty(t);
				for (const [table, n] of Object.entries(before))
					expect(after[table] ?? -1, `table ${table}`).toBeGreaterThanOrEqual(
						n,
					);
				expect(
					rows<{ integrity_check: string }>("pragma integrity_check")[0]
						.integrity_check,
				).toBe("ok");
				expect(
					rows<{ value: string }>(
						`select value from setting where key = '${SETTING_KEY}'`,
					)[0].value,
				).toBe('"kept"');

				// through the API: the stack and the note are still there, and the owner signs in with the old password
				api.login(PASSWORD);
				expect(JSON.stringify(api.query("stacks.list"))).toContain(STACK);
				expect(JSON.stringify(api.query("notes.tree"))).toContain(NOTE);

				// the installer's own copy of the database from before the upgrade
				expect(
					sh("ls /var/lib/neo/backup-pre-upgrade").trim().split("\n"),
				).toHaveLength(1);

				const v = run(["bash", `${remote}/new/neo/install/verify.sh`]);
				expect(v.status, v.out).toBe(0);
				expect(
					sh("systemctl show -p ProtectProc --value neo-helper.service").trim(),
				).toBe("invisible");
				expect(
					sh("systemctl is-active neo.service neo-helper.service").trim(),
				).toBe("active\nactive");
			},
			25 * 60_000,
		);

		it(
			"the manual rollback of the checklist brings the pre-wave release back, with its rows",
			async () => {
				const since = sh("date '+%Y-%m-%d %H:%M:%S'").trim();
				// the four steps of the checklist (step 8) and of install/README.md "Rollback", as written there
				sh("systemctl stop neo.service neo-helper.service");
				sh(
					"sed -i '/^NEO_FEATURES=/ s/,updates,activity,assistant,terminal\\.servers$//' /etc/neo/neo.env",
				);
				sh(
					`cd /opt/neo && ln -sfn releases/${oldVersion} current.new && mv -T current.new current`,
				);
				sh("systemctl start neo-helper.service neo.service");

				const api3 = new Api();
				await api3.waitHealthy();
				expect(ok(["curl", "-fsS", "http://127.0.0.1:8080/healthz"])).toContain(
					`"version":"${oldVersion}"`,
				);
				expect(envFeatures()).toBe(oldFeatures);
				expect(
					sh("systemctl is-active neo.service neo-helper.service").trim(),
				).toBe("active\nactive");
				// it stays up: not a crash loop that happens to be between two starts
				await new Promise((resolve) => setTimeout(resolve, 8000));
				expect(
					sh("systemctl show -p NRestarts --value neo.service").trim(),
				).toBe("0");
				expect(
					sh(
						`journalctl -u neo.service --since '${since}' --no-pager | grep -c ZodError; true`,
					).trim(),
				).toBe("0");

				// the database is the wave's (the old release applies nothing and ignores the added tables), and the data is there
				expect(
					rows<{ n: number }>(
						"select count(*) as n from __drizzle_migrations",
					)[0].n,
				).toBe(newMigrations);
				// the rolled-back release is the old one again: no device approval
				api.login(PASSWORD, { expectApproval: false });
				expect(JSON.stringify(api.query("stacks.list"))).toContain(STACK);
				expect(JSON.stringify(api.query("notes.tree"))).toContain(NOTE);
			},
			10 * 60_000,
		);
	},
);
