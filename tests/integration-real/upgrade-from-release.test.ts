import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	loadReleaseKeys,
	verifySigned,
} from "../../apps/server/src/updates/signature.js";
import {
	channelOf,
	compareRelease,
	releaseComment,
	signatureName,
} from "../../packages/shared/src/release-version.js";
import type { ReleaseTestKey } from "../support/release-test-key.js";
import {
	container,
	install,
	ok,
	releaseArch,
	releaseTarball,
	releaseVersion,
	removeNeo,
	root,
	run,
	sh,
	skipRealHost,
} from "./helpers.js";
import { PASSWORD } from "./neo-host.js";
import {
	runSecond,
	SECOND_NAME,
	startSecond,
	stopSecond,
} from "./second-target.js";
import {
	type BuildFacts,
	HOST_KEY_DIR,
	newTestKey,
	putPublicKey,
	removePublicKey,
	signManifest,
} from "./signed-release.js";
import { Api, ORIGIN, waitFor } from "./vm-api.js";

// An owner's way from a PUBLISHED release to the build of this checkout, on two boxes (the dev target and a second one), and back.
// The published release is checked (signature with the keys of this repository, SHA-256) and installed with its own install.sh;
// box 2 is added with the command the panel shows; the owner's things are made; then the build of this checkout, signed with a
// throwaway test key, is uploaded to the OLD release's Updates page and applied, so the old helper and the new installer do the
// work and box 1 hands the build to box 2. Last, "Roll back" with the database copy, as docs/updates.md describes it.
//
// It needs the files of a published release for the arch of the dev target (tarball, manifest, signature) in one
// folder, named by NEO_UPGRADE_FROM_DIR; without it the group is skipped. The test itself downloads nothing. How to run it is in
// docs/contributing.md. Not covered: a deployed stack, a reboot of either box, the browser itself, the release feed.
const fromDir = process.env.NEO_UPGRADE_FROM_DIR ?? "";
const skipUpgrade =
	fromDir === ""
		? "NEO_UPGRADE_FROM_DIR is not set (the folder with the files of a published release)"
		: null;

const remote = `/var/tmp/neo-upgrade-release-${process.pid}`;
const DB = "/var/lib/neo/neo.db";
const NODE = "/opt/neo/node/bin/node";
const MIB = 1024 * 1024;
const VM = "neo-keeper";
// What this dev target leaves out of the owner's default install: Tailscale needs its own package server and an account,
// the Windows driver ISO is 700 MB from another server.
const INSTALL_FLAGS = ["--no-tailscale", "--no-virtio-win"];
const BOX_FLAGS =
	"--allow-tcg --skip-bridge --no-tailscale --no-docker --no-virtio-win";

const STACK = "neo-t-upgrade";
const NOTE = "Upgrade probe";
const SECRET_KEY = "API_PASSWORD";
const SECRET = "a stored secret of the upgrade test";
const COMPOSE = `services:\n  web:\n    image: busybox:1.37\n    command: sleep 3600\n    environment:\n      ${SECRET_KEY}: \${${SECRET_KEY}}\n`;
const RETENTION = { deployCount: 61, deployDays: 101, revisionsKept: 23 };
const TOKEN_NAME = "upgrade probe";
/** A default feature the owner takes out before the update: it has to stay out. */
const TAKEN_OUT = "machines.qemu-log";

// The database is opened by neo's own user, so that no root-owned -wal or -shm is left for the service to trip over.
const SQL_ROWS = `const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(process.argv[1]);console.log(JSON.stringify(db.prepare(process.argv[2]).all()))`;
const SNAPSHOT = `const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(process.argv[1]);const out={};for(const t of db.prepare("select name from sqlite_master where type='table'").all()){if(t.name.startsWith('sqlite_')||t.name.startsWith('__drizzle'))continue;out[t.name]=db.prepare('select count(*) as n from "'+t.name+'"').get().n}console.log(JSON.stringify(out))`;
/** Tables a later migration empties on purpose (0159: the one waiting browser of the older sign-in). */
const EMPTIED = ["login_approval", "login_approval_mark"];
/**
 * Settings rows that may hold another value afterwards: a later release renames a sign-in choice inside the access policy (0159),
 * and a running neod rewrites its own bookkeeping (heartbeats, when it last thinned or pruned, the version it last saw).
 */
const MAY_CHANGE =
	/^access\.policy$|heartbeat$|(thinned|pruned)At$|\.lastVersion$/;

function rows<T>(sql: string, db = DB): T[] {
	const out = ok([NODE, "--no-warnings", "-e", SQL_ROWS, db, sql], "neo");
	return JSON.parse(out.trim().split("\n").at(-1) ?? "[]") as T[];
}

function snapshot(): Record<string, number> {
	const out = ok([NODE, "--no-warnings", "-e", SNAPSHOT, DB], "neo");
	return JSON.parse(out.trim().split("\n").at(-1) ?? "{}") as Record<
		string,
		number
	>;
}
interface Applied {
	hash: string;
	created_at: number;
}
const applied = (db = DB) =>
	rows<Applied>(
		"select hash, created_at from __drizzle_migrations order by id",
		db,
	);

type Exec = (args: string[]) => { status: number; out: string; err: string };
const onBox1: Exec = (args) => run(args);
const onBox2: Exec = (args) => runSecond(args);

const now = (exec: Exec) => exec(["date", "+%s"]).out.trim();

/** The failed units of a box, without the console login: a container has no tty1, so that getty can run into its start limit. */
const failedUnits = (exec: Exec): string[] =>
	exec(["systemctl", "--failed", "--no-legend", "--plain"])
		.out.split("\n")
		.map((line) => line.trim().split(" ")[0] ?? "")
		.filter((unit) => unit !== "" && !unit.startsWith("getty@"));

/**
 * What a box wrote at error level since `since`: journal entries of priority err and worse, and the error and fatal lines of
 * neod's own JSON log (which the journal keeps at priority info). Numbers and ids are blanked, so two runs of the same message
 * are one.
 */
function errorsSince(exec: Exec, since: string): string[] {
	const blank = (text: string) =>
		text
			.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "<id>")
			.replace(/\b[0-9a-f]{12,}\b/g, "<hex>")
			.replace(/\d+/g, "N");
	const text = (args: string) => {
		const r = exec(["bash", "-c", args]);
		if (r.status !== 0) throw new Error(`${args}: ${r.err}`);
		return r.out.split("\n").filter((line) => line.startsWith("{"));
	};
	// a journal that cannot be read would make this check say nothing
	const last = exec([
		"journalctl",
		"--since",
		`@${since}`,
		"-n",
		"1",
		"-o",
		"cat",
	]);
	if (last.out.trim() === "") throw new Error(`no journal since ${since}`);
	const journal = text(`journalctl --since @${since} -p err -o json --no-pager`)
		.map((line) => JSON.parse(line) as Record<string, unknown>)
		// a container's kernel log is the one of the machine that runs it, not the box's
		.filter((e) => e._TRANSPORT !== "kernel")
		.map(
			(e) =>
				`${String(e.SYSLOG_IDENTIFIER ?? e._SYSTEMD_UNIT ?? "?")}: ${String(e.MESSAGE)}`,
		);
	const logged = text(
		`journalctl --since @${since} -u 'neo*' -o cat --no-pager | grep -E '"level":(50|60)' || true`,
	).map((line) => {
		const e = JSON.parse(line) as { msg?: string; err?: { message?: string } };
		return `neod log: ${e.msg ?? ""} ${e.err?.message ?? ""}`;
	});
	return [...new Set([...journal, ...logged].map(blank))].sort();
}

interface Published {
	version: string;
	tarball: string;
	manifest: { sha256: string; size: number; migrations: number };
}

/** The release in `dir` for this arch, after its signature (the keys of this repository) and its SHA-256 were checked. */
async function published(dir: string): Promise<Published> {
	const manifests = readdirSync(dir).filter((f) =>
		f.endsWith(`-linux-${releaseArch}.manifest.json`),
	);
	expect(
		manifests,
		`one ${releaseArch} manifest is expected in ${dir}`,
	).toHaveLength(1);
	const bytes = readFileSync(join(dir, manifests[0] as string));
	const manifest = JSON.parse(bytes.toString("utf8")) as {
		channel: "release" | "beta" | "nightly";
		version: string;
		arch: "amd64" | "arm64";
		file: string;
		sha256: string;
		size: number;
		migrations: number;
	};
	const keys = await loadReleaseKeys(
		[
			{ dir: join(root, "install", "update", "keys"), scope: "any" },
			{
				dir: join(root, "install", "update", "keys", "nightly"),
				scope: "nightly",
			},
		],
		null,
	);
	const signed = verifySigned(
		bytes,
		readFileSync(join(dir, signatureName(manifest.version, releaseArch))),
		keys,
	);
	expect(signed.key.scope === "any" || manifest.channel === "nightly").toBe(
		true,
	);
	expect(signed.trustedComment).toBe(releaseComment(manifest));
	const tarball = join(dir, manifest.file);
	expect(statSync(tarball).size).toBe(manifest.size);
	const sha256 = createHash("sha256").update(readFileSync(tarball)).digest();
	expect(sha256.toString("hex")).toBe(manifest.sha256);
	return { version: manifest.version, tarball, manifest };
}

interface BoxView {
	id: string;
	name: string;
	link: string;
	release: string | null;
	update?: { step: string; message: string | null };
}
interface State {
	runningVersion: string;
	active: { id: string } | null;
	last: { id: string; state: string; message: string | null } | null;
	rollback: {
		version: string;
		needsDatabaseCopy: boolean;
		dbCopy: string | null;
	} | null;
}
interface Policy {
	levels: Record<string, Record<string, string>>;
	extraLan: string[];
	signin: Record<string, Record<string, unknown>>;
}

describe.skipIf(skipRealHost || skipUpgrade !== null)(
	skipUpgrade === null
		? "update from a published release to this build, on two boxes, and back"
		: `update from a published release to this build (skipped: ${skipUpgrade})`,
	() => {
		const api = new Api();
		let work = "";
		let from: Published;
		let oldVersion = "";
		let newVersion = "";
		let newMigrations: { tag: string; when: number; hash: string }[] = [];
		let key: ReleaseTestKey;
		let boxId = "";
		let vm = { pid: "", libvirt: "" };
		let tokenValue = "";
		/** When the update started, by each box's own clock. */
		let since = { box1: "", box2: "" };
		let before: {
			tables: Record<string, number>;
			applied: Applied[];
			settings: Map<string, string>;
			policy: Policy;
			features: string[];
			defaults: unknown;
			errors1: string[];
			errors2: string[];
		};

		const current = () => sh("readlink /opt/neo/current").trim();
		const health = () =>
			run(["curl", "-fsS", "--max-time", "5", "http://127.0.0.1:8080/healthz"])
				.out;
		const features = () =>
			sh("grep '^NEO_FEATURES=' /etc/neo/neo.env")
				.trim()
				.slice("NEO_FEATURES=".length)
				.split(",");
		const state = () => api.query<State>("neoUpdate.get");
		const tryState = (): State | null => {
			try {
				return state();
			} catch {
				return null;
			}
		};
		const confirmed = <T>(path: string, body: unknown): T => {
			api.do("auth.confirm", { password: PASSWORD });
			return api.do<T>(path, body);
		};
		const box2 = () =>
			api.query<BoxView[]>("boxes.list").find((b) => b.id === boxId);
		const box2Runs = (release: string, minutes = 25) =>
			waitFor(
				`box 2 to run ${release}`,
				() => {
					try {
						const b = box2();
						return b?.link === "online" && b.release === release ? b : null;
					} catch {
						return null;
					}
				},
				minutes * 60_000,
				3000,
			);
		const box2Current = () =>
			runSecond(["readlink", "/opt/neo/current"]).out.trim();
		const vmFacts = () => ({
			pid:
				runSecond(["pgrep", "-f", `guest=${VM}`])
					.out.trim()
					.split("\n")[0] ?? "",
			libvirt: runSecond([
				"systemctl",
				"show",
				"libvirtd.service",
				"--property",
				"MainPID",
				"--value",
			]).out.trim(),
		});
		const settings = () =>
			new Map(
				rows<{ key: string; value: string }>(
					"select key, value from setting",
				).map((r) => [r.key, r.value]),
			);
		/** A JSON-RPC call to neod's MCP endpoint the way Caddy hands it over, with the owner's API token. */
		const mcp = () =>
			run([
				"curl",
				"-sS",
				"--max-time",
				"30",
				"-i",
				"-X",
				"POST",
				"-H",
				"x-neo-listener: internal",
				"-H",
				`authorization: Bearer ${tokenValue}`,
				"-H",
				"content-type: application/json",
				"-H",
				"accept: application/json, text/event-stream",
				"-d",
				'{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
				"http://127.0.0.1:8080/mcp",
			]).out;

		/** The owner's things, read through the API: the same calls work on the old release and on this build. */
		function expectOwnerThings(): void {
			expect(JSON.stringify(api.query("notes.tree"))).toContain(NOTE);
			expect(JSON.stringify(api.query("stacks.list"))).toContain(STACK);
			expect(api.query("stacks.compose.get", { name: STACK })).toMatchObject({
				text: COMPOSE,
			});
			expect(
				confirmed("stacks.env.reveal", { name: STACK, key: SECRET_KEY }),
			).toEqual({ value: SECRET });
			expect(api.query("settings.docker.get")).toEqual(RETENTION);
			expect(api.query("backups.defaults.get")).toEqual(before.defaults);
			const { policy } = api.query<{ policy: Policy }>("access.policy");
			expect(policy.extraLan).toEqual(before.policy.extraLan);
			// apps a later release added are filled in; every level the owner had stays
			for (const [app, levels] of Object.entries(before.policy.levels))
				expect(policy.levels[app], `access level of ${app}`).toEqual(levels);
			expect(JSON.stringify(api.query("apiTokens.list"))).toContain(TOKEN_NAME);
		}

		/** Copies `tarball` into the dev target and unpacks it there. */
		function unpack(tarball: string, into: string): void {
			ok(["mkdir", "-p", `${remote}/${into}`]);
			execFileSync("docker", [
				"cp",
				tarball,
				`${container}:${remote}/${into}.tar.gz`,
			]);
			ok([
				"tar",
				"-xzf",
				`${remote}/${into}.tar.gz`,
				"-C",
				`${remote}/${into}`,
			]);
		}

		/** Uploads the build of this checkout the way the Updates page does (begin, chunks, finish with manifest and signature). */
		function upload(path: string, facts: BuildFacts): void {
			const channel = channelOf(facts.version);
			if (!channel) throw new Error(`no channel for ${facts.version}`);
			const signed = signManifest(facts, { key, channel });
			const begun = api.do<{ uploadId: string; chunkBytes: number }>(
				"neoUpdate.upload.begin",
				{ fileName: signed.fileName, sizeBytes: facts.size },
			);
			for (let offset = 0; offset < facts.size; offset += begun.chunkBytes) {
				sh(
					`dd if=${path} of=${remote}/chunk bs=${MIB} skip=${offset / MIB} count=${begun.chunkBytes / MIB} status=none`,
				);
				const r = api.curl(
					[
						"-i",
						"-X",
						"PUT",
						"-H",
						"content-type: application/octet-stream",
						"-H",
						"Expect:",
						"-H",
						`x-neo-offset: ${offset}`,
						"-H",
						`cookie: ${api.cookie}`,
						"-H",
						`x-neo-csrf: ${api.csrf}`,
						"-H",
						`origin: ${ORIGIN}`,
						"--data-binary",
						`@${remote}/chunk`,
						`http://127.0.0.1:8080/upload/neo-update/${begun.uploadId}`,
					],
					120,
				);
				expect(r.out).toMatch(/^HTTP\/\S+ 204/);
			}
			const preview = api.do<{ version: string; runningVersion: string }>(
				"neoUpdate.upload.finish",
				{
					uploadId: begun.uploadId,
					manifest: signed.manifest,
					signature: signed.signature,
				},
				600,
			);
			expect(preview).toMatchObject({
				version: facts.version,
				runningVersion: oldVersion,
			});
		}

		const installLog = () =>
			run(["tail", "-n", "60", "/var/lib/neo-update/install.log"]).out;

		beforeAll(async () => {
			from = await published(fromDir);
			oldVersion = from.version;
			newVersion = releaseVersion();
			expect(
				compareRelease(newVersion, oldVersion),
				`${newVersion} is not newer than ${oldVersion}: set NEO_RELEASE_VERSION`,
			).toBe(1);
			expect(existsSync(releaseTarball())).toBe(true);
			key = newTestKey();
			work = mkdtempSync(join(tmpdir(), "neo-upgrade-release-"));
			// the new build's migrations, from the build itself
			execFileSync("tar", [
				"-xzf",
				releaseTarball(),
				"-C",
				work,
				"neo/app/drizzle",
			]);
			const drizzle = join(work, "neo", "app", "drizzle");
			newMigrations = (
				JSON.parse(
					readFileSync(join(drizzle, "meta", "_journal.json"), "utf8"),
				) as { entries: { tag: string; when: number }[] }
			).entries.map((e) => ({
				tag: e.tag,
				when: e.when,
				hash: createHash("sha256")
					.update(readFileSync(join(drizzle, `${e.tag}.sql`)))
					.digest("hex"),
			}));
			removeNeo();
			run(["rm", "-rf", "/var/lib/neo-update", "/usr/local/lib/neo/update"]);
			stopSecond();
			startSecond();
			// the second container got a machine id of its own after its journal had started: journalctl reads by that id
			expect(
				runSecond(["systemctl", "restart", "systemd-journald"]).status,
			).toBe(0);
			unpack(from.tarball, "old");
			unpack(releaseTarball(), "new");
		}, 20 * 60_000);

		afterAll(() => {
			removePublicKey(HOST_KEY_DIR, "test-host");
			stopSecond();
			run([
				"bash",
				`${remote}/new/neo/install/uninstall.sh`,
				"--purge-data",
				"--yes",
			]);
			removeNeo();
			run(["rm", "-rf", remote, "/var/lib/neo-update"]);
			if (work) rmSync(work, { recursive: true, force: true });
		}, 10 * 60_000);

		it(
			"installs the published release with its own install.sh, and the owner signs in",
			async () => {
				const r = install(`${remote}/old`, ...INSTALL_FLAGS);
				expect(r.status, `${r.err}\n${r.out}`).toBe(0);
				expect(current()).toBe(`releases/${oldVersion}`);
				api.signIn(r.out, PASSWORD);
				await api.waitHealthy();
				expect(health()).toContain(`"version":"${oldVersion}"`);
				expect(applied()).toHaveLength(from.manifest.migrations);
				// No look at GitHub from a test, and the key this dev target trusts for the build below.
				api.do("neoUpdate.setAutoCheck", { autoCheck: false });
				putPublicKey(key, HOST_KEY_DIR, "test-host");
			},
			30 * 60_000,
		);

		it(
			"adds box 2 with the command of the published release, and a machine runs on it",
			async () => {
				const started = confirmed<{ id: string; command: string }>(
					"boxes.addStart",
					{ name: "box-2", color: "teal" },
				);
				boxId = started.id;
				const added = runSecond(
					[
						"bash",
						"-c",
						`cd /var/tmp && rm -f neo-setup.sh && ${started.command} ${BOX_FLAGS}`,
					],
					{ timeoutMs: 2_400_000 },
				);
				expect(added.status, added.err + added.out).toBe(0);
				await box2Runs(oldVersion, 5);
				// the same key on box 2: its helper checks what box 1 sends
				const keyFile = join(work, "test-host.pub");
				writeFileSync(keyFile, key.pubText);
				execFileSync("docker", [
					"cp",
					keyFile,
					`${SECOND_NAME}:/var/tmp/test-host.pub`,
				]);
				const placed = runSecond([
					"bash",
					"-c",
					`install -d -m 0755 -o root -g root ${HOST_KEY_DIR} && install -m 0644 -o root -g root /var/tmp/test-host.pub ${HOST_KEY_DIR}/test-host.pub`,
				]);
				expect(placed.status, placed.err).toBe(0);

				const machine =
					releaseArch === "arm64"
						? "<os><type arch='aarch64' machine='virt'>hvm</type></os><features><gic version='3'/></features><cpu mode='custom' match='exact'><model>max</model></cpu>"
						: "<os><type arch='x86_64' machine='q35'>hvm</type></os>";
				const virsh = ["virsh", "-c", "qemu:///system"];
				const define = runSecond([...virsh, "define", "/dev/stdin"], {
					input: `<domain type='qemu'><name>${VM}</name><memory unit='MiB'>64</memory><vcpu>1</vcpu>${machine}</domain>`,
				});
				expect(define.status, define.err).toBe(0);
				const start = runSecond([...virsh, "start", VM]);
				expect(start.status, start.err).toBe(0);
				vm = vmFacts();
				expect(vm.pid).toMatch(/^\d+$/);
				expect(vm.libvirt).toMatch(/^[1-9]\d*$/);
			},
			60 * 60_000,
		);

		it(
			"the owner makes a note, a stack with a secret, settings, access levels, an API token and a backup setting",
			async () => {
				api.do("notes.create", { parentId: null, kind: "page", title: NOTE });
				api.do("stacks.create", {
					opId: api.opId(),
					name: STACK,
					source: { kind: "inline" },
					compose: COMPOSE,
					tags: [],
					description: "kept through the update",
					env: [],
					internal: null,
					publicHostname: null,
					deploy: false,
				});
				const stack = await waitFor(
					"the stack",
					() => {
						try {
							return api.query<{ id: string }>("stacks.get", { name: STACK });
						} catch {
							return null;
						}
					},
					60_000,
				);
				api.do("stacks.env.set", {
					name: STACK,
					id: stack.id,
					key: SECRET_KEY,
					kind: "secret",
					value: SECRET,
				});
				api.do("settings.docker.set", RETENTION);
				const defaults = api.query<Record<string, unknown>>(
					"backups.defaults.get",
				);
				api.do("backups.defaults.set", { ...defaults, at: "03:17" });
				const { policy } = api.query<{ policy: Policy }>("access.policy");
				const levels = structuredClone(policy.levels);
				(levels.files as Record<string, string>).tailscale = "view";
				(levels.docker as Record<string, string>).internet = "view";
				confirmed("access.save", {
					policy: { ...policy, levels, extraLan: ["192.168.1.0/24"] },
				});
				tokenValue = confirmed<{ token: string }>("apiTokens.create", {
					name: TOKEN_NAME,
					ceiling: "read",
					allowShell: false,
					lifetime: "90d",
					kind: "mcp",
				}).token;
				expect(mcp()).toMatch(/^HTTP\/\S+ 200/);

				// an owner's own feature list: one default taken out
				expect(features()).toContain(TAKEN_OUT);
				sh(
					`sed -i '/^NEO_FEATURES=/ s/,${TAKEN_OUT.replace(".", "\\.")},/,/' /etc/neo/neo.env`,
				);
				expect(features()).not.toContain(TAKEN_OUT);
				sh("systemctl restart neo.service");
				await api.waitHealthy();
				await box2Runs(oldVersion, 3);

				before = {
					tables: snapshot(),
					applied: applied(),
					settings: settings(),
					policy: api.query<{ policy: Policy }>("access.policy").policy,
					features: features(),
					defaults: api.query("backups.defaults.get"),
					errors1: [],
					errors2: [],
				};
				expect(before.policy.levels.files?.tailscale).toBe("view");
				for (const table of ["stack", "setting", "api_token", "box"])
					expect(before.tables[table], table).toBeGreaterThanOrEqual(1);
				expectOwnerThings();
				before.errors1 = errorsSince(onBox1, "0");
				before.errors2 = errorsSince(onBox2, "0");
			},
			10 * 60_000,
		);

		it(
			"updates through the published release's own Updates page, box 2 along with it",
			async () => {
				const path = `${remote}/new.tar.gz`;
				const migrations = newMigrations.length;
				upload(path, {
					version: newVersion,
					arch: releaseArch,
					sha256: sh(`sha256sum ${path}`).split(" ")[0] as string,
					size: Number(sh(`stat -c %s ${path}`)),
					unpackedBytes:
						Number(sh(`du -sb ${remote}/new/neo | cut -f1`)) + 16 * MIB,
					migrations,
				});
				since = { box1: now(onBox1), box2: now(onBox2) };
				const started = api.do<{ id: string }>("neoUpdate.install", {
					confirm: newVersion,
				});
				const done = await waitFor(
					`run ${started.id} to end`,
					() => {
						const s = tryState();
						return s && !s.active && s.last?.id === started.id ? s.last : null;
					},
					20 * 60_000,
					2000,
				);
				expect(done.state, `${done.message ?? ""}\n${installLog()}`).toBe(
					"succeeded",
				);
				expect(current()).toBe(`releases/${newVersion}`);
				const box = await box2Runs(newVersion);
				expect(box.update).toBeUndefined();
				expect(box2Current()).toBe(`releases/${newVersion}`);
				expect(vmFacts()).toEqual(vm);
			},
			60 * 60_000,
		);

		it("answers with this build, with every migration applied in order and every row of the owner's still there", () => {
			expect(health()).toContain(`"version":"${newVersion}"`);
			expect(state().runningVersion).toBe(newVersion);
			const now = applied();
			expect(now.slice(0, before.applied.length)).toEqual(before.applied);
			expect(now).toEqual(
				newMigrations.map((m) => ({ hash: m.hash, created_at: m.when })),
			);
			const after = snapshot();
			for (const [table, n] of Object.entries(before.tables))
				if (!EMPTIED.includes(table))
					expect(after[table] ?? -1, `table ${table}`).toBeGreaterThanOrEqual(
						n,
					);
			expect(
				rows<{ integrity_check: string }>("pragma integrity_check"),
			).toEqual([{ integrity_check: "ok" }]);
			const kept = settings();
			const changed = [...before.settings].filter(
				([name, value]) => kept.get(name) !== value,
			);
			expect(
				changed.map(([name]) => name).filter((n) => !MAY_CHANGE.test(n)),
			).toEqual([]);
		});

		it("keeps sign-in, the note, the stack and its secret, the settings, the access levels and the API token usable", () => {
			// the session from before the update still reads, then a new browser signs in with the password
			expect(JSON.stringify(api.query("notes.tree"))).toContain(NOTE);
			api.login(PASSWORD);
			expectOwnerThings();
			expect(mcp()).toMatch(/^HTTP\/\S+ 200/);
			// and writes work: a second note, gone again with the rollback below
			api.do("notes.create", {
				parentId: null,
				kind: "page",
				title: "Made after the update",
			});
		});

		it(
			"keeps the owner's feature list, passes verify.sh on both boxes, made a copy of the database first and logged no new error",
			() => {
				const list = features();
				expect(list.slice(0, before.features.length)).toEqual(before.features);
				expect(list).not.toContain(TAKEN_OUT);

				const verify = run(
					["bash", `${remote}/new/neo/install/verify.sh`],
					undefined,
					600_000,
				);
				expect(verify.status, verify.out).toBe(0);
				expect(failedUnits(onBox1), "failed units on box 1").toEqual([]);
				expect(failedUnits(onBox2), "failed units on box 2").toEqual([]);

				// the copy of the installer (neo stopped) and the one neod made before it started the update
				const dir = sh(
					`ls -d /var/lib/neo/backup-pre-upgrade/*-${oldVersion}`,
				).trim();
				for (const copy of [
					`${dir}/neo.db`,
					`/var/lib/neo/backups/pre-update-${oldVersion}.db`,
				]) {
					expect(applied(copy), copy).toEqual(before.applied);
					expect(
						rows<{ n: number }>(
							`select count(*) as n from note where title = '${NOTE}'`,
							copy,
						),
						copy,
					).toEqual([{ n: 1 }]);
				}

				const fresh = (found: string[], known: string[]) =>
					found.filter((line) => !known.includes(line));
				expect(
					fresh(errorsSince(onBox1, since.box1), before.errors1),
					"new at error level on box 1",
				).toEqual([]);
				expect(
					fresh(errorsSince(onBox2, since.box2), before.errors2),
					"new at error level on box 2",
				).toEqual([]);
			},
			10 * 60_000,
		);

		it(
			"rolls back from the Updates page: the published release runs again on the database from before the update",
			async () => {
				const target = state().rollback;
				expect(target).toMatchObject({
					version: oldVersion,
					needsDatabaseCopy: true,
				});
				api.do("neoUpdate.rollback", {
					confirm: oldVersion,
					restoreDatabase: true,
				});
				await waitFor(
					`the rollback to ${oldVersion}`,
					() =>
						health().includes(`"version":"${oldVersion}"`) &&
						run(["systemctl", "is-active", "neo-update.service"]).out.trim() !==
							"active",
					15 * 60_000,
					2000,
				);
				expect(
					JSON.parse(sh("cat /var/lib/neo-update/status.json")),
				).toMatchObject({ kind: "rollback", state: "succeeded" });
				expect(current()).toBe(`releases/${oldVersion}`);
				expect(applied()).toEqual(before.applied);
				expect(
					rows<{ integrity_check: string }>("pragma integrity_check"),
				).toEqual([{ integrity_check: "ok" }]);
				expect(
					sh("systemctl is-active neo.service neo-helper.service").trim(),
				).toBe("active\nactive");

				// docs/updates.md: a rollback with the database signs everybody out; sign in again, make new API tokens
				expect(mcp()).not.toMatch(/^HTTP\/\S+ 200/);
				api.login(PASSWORD);
				const tree = JSON.stringify(api.query("notes.tree"));
				expect(tree).toContain(NOTE);
				expect(tree).not.toContain("Made after the update");
				expect(
					confirmed("stacks.env.reveal", { name: STACK, key: SECRET_KEY }),
				).toEqual({ value: SECRET });
				expect(api.query("settings.docker.get")).toEqual(RETENTION);
				expect(api.query("access.policy")).toMatchObject({
					policy: before.policy,
				});
				await box2Runs(oldVersion);
				expect(box2Current()).toBe(`releases/${oldVersion}`);
				expect(vmFacts()).toEqual(vm);
				// it stays up: not a crash loop that happens to be between two starts
				await new Promise((resolve) => setTimeout(resolve, 10_000));
				expect(
					sh("systemctl show -p NRestarts --value neo.service").trim(),
				).toBe("0");
			},
			45 * 60_000,
		);
	},
);
