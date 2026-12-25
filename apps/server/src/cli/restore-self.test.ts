import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { FakeRestic } from "../backups/docker/mock-restic.js";
import type { NeoSelfPaths } from "../backups/neo-self/paths.js";
import type { SwapDeps } from "../backups/neo-self/swap.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { owner, setting } from "../db/schema.js";
import { type CliIo, runNeo } from "./neo.js";
import {
	hasOwner,
	makeStagingRoot,
	parseRestoreSelfArgs,
	prepareAdvice,
	type RestoreSelfDeps,
	restoreSelf,
	runAs,
	RESTORE_SELF_EXIT as X,
} from "./restore-self.js";

const PASSWORD = "p".repeat(43);
const IMAGE = `restic/restic@sha256:${"a".repeat(64)}`;

let base: string;
let paths: NeoSelfPaths;
let restic: FakeRestic;
let out: string[];
let err: string[];
let mounts: { server: string; export: string; version: string; dir: string }[];
let unmounted: string[];
let systemctl: string[][];
let uid: number;
let password: string;
let answers: string[];
let env: Record<string, string>;

const io = () => ({
	out: (l: string) => out.push(l),
	err: (l: string) => err.push(l),
	readRepoPassword: async () => password,
	ask: async (q: string) => {
		out.push(q);
		return answers.shift() ?? "";
	},
});

function deps(over: Partial<RestoreSelfDeps> = {}): RestoreSelfDeps {
	return {
		uid: () => uid,
		docker: {
			runOnce: restic.runOnce,
			runOnceStream: restic.runOnceStream as never,
		},
		mount: async (spec, dir) => {
			mounts.push({ ...spec, dir });
		},
		unmount: async (dir) => {
			unmounted.push(dir);
		},
		tempDir: async () => mkdtempSync(join(base, "tmp-")),
		swapDeps: async (): Promise<SwapDeps> => ({
			paths,
			neoUid: process.getuid?.() ?? 0,
			neoGid: process.getgid?.() ?? 0,
			rootUid: process.getuid?.() ?? 0,
			systemctl: async (args) => {
				systemctl.push(args);
				return { code: 0 };
			},
			healthy: async () => true,
			sleep: async () => {},
			now: () => 1_000,
			log: () => {},
			settleMs: 0,
			healthWaitMs: 100,
			healthEveryMs: 10,
		}),
		now: () => Date.UTC(2026, 11, 15, 2, 30),
		...over,
	};
}

const text = (p: string) => readFileSync(p, "utf8");
const write = (p: string, t: string) => {
	mkdirSync(join(p, ".."), { recursive: true });
	writeFileSync(p, t, { mode: 0o600 });
};

let empty: Buffer | undefined;

/** A real database of neod, as the bytes of its file: `fill` writes into it first. */
function databaseWith(fill: (client: Database.Database) => void): Buffer {
	if (!empty) {
		const db = openDb(":memory:");
		runMigrations(db);
		empty = db.$client.serialize();
		db.$client.close();
	}
	const client = new Database(empty);
	fill(client);
	const bytes = client.serialize();
	client.close();
	return bytes;
}

/** A database that says which backup it is of. */
const databaseOf = (time: number): Buffer =>
	databaseWith((client) => {
		client
			.prepare(
				"insert into setting (key, value, updated_at) values ('test.marker', ?, 1)",
			)
			.run(JSON.stringify(`database of ${time}`));
	});

const rows = (path: string, sql: string): unknown[] => {
	const client = new Database(path, { readonly: true, fileMustExist: true });
	try {
		return client.prepare(sql).all();
	} finally {
		client.close();
	}
};

/** What the database in place says it is. */
const markerOf = (path: string): unknown => {
	const [row] = rows(
		path,
		"select value from setting where key = 'test.marker'",
	) as { value: string }[];
	return row ? JSON.parse(row.value) : null;
};

function seed(
	time = Date.UTC(2026, 11, 14, 2, 30),
	extra: Record<string, string | Buffer> = {},
) {
	const files = new Map<string, Buffer>([
		["/neo-self/database/neo.db", databaseOf(time)],
		["/neo-self/vault-key/secret.key", Buffer.from("restored key")],
		[
			"/neo-self/stack-files/projects/app/compose.yaml",
			Buffer.from("restored compose"),
		],
		...Object.entries(extra).map(
			([k, v]) =>
				[k, typeof v === "string" ? Buffer.from(v) : v] as [string, Buffer],
		),
	]);
	return restic.seed({
		time,
		tags: ["neo", "item:neo"],
		paths: [
			"/neo-self/database",
			"/neo-self/vault-key",
			"/neo-self/stack-files/projects",
		],
		files,
	});
}

beforeEach(() => {
	base = mkdtempSync(join(tmpdir(), "neo-restore-self-test-"));
	const at = (...p: string[]) => join(base, ...p);
	paths = {
		db: at("var", "neo.db"),
		secretKey: at("var", "secret.key"),
		stagingRoot: at("var", "staging"),
		restoredRoot: at("var", "restored"),
		memoryRestoredDir: at("var", "memory-restored"),
		stacksRoot: at("srv", "stacks"),
		stacksState: at("var", "stacks"),
		wallpaperDir: at("var", "wallpaper"),
		iconsDir: at("var", "icons"),
		notesDir: at("var", "notes"),
		envFile: at("etc", "neo.env"),
	};
	env = {
		NEO_DB: paths.db,
		NEO_SECRET_KEY: paths.secretKey,
		NEO_STAGING_DIR: paths.stagingRoot,
		NEO_RESTORED_DIR: paths.restoredRoot,
		NEO_STACKS_ROOT: paths.stacksRoot,
		NEO_STACKS_STATE: paths.stacksState,
		NEO_WALLPAPER_DIR: paths.wallpaperDir,
		NEO_ICONS_DIR: paths.iconsDir,
		NEO_NOTES_DIR: paths.notesDir,
		NEO_RESTIC_IMAGE: IMAGE,
	};
	restic = new FakeRestic(() => 1_800_000_000_000);
	restic.repo = { password: PASSWORD, snapshots: [] };
	out = [];
	err = [];
	mounts = [];
	unmounted = [];
	systemctl = [];
	uid = 0;
	password = PASSWORD;
	answers = [];
	// a fresh install: a database without an owner, a key of its own
	write(paths.secretKey, "fresh key");
	const db = openDb(paths.db);
	runMigrations(db);
	db.$client.close();
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe("the arguments", () => {
	test("a share with a folder, or a repository path, with an optional backup and --yes", () => {
		expect(
			parseRestoreSelfArgs([
				"--share",
				"nas.example.org:/volume1/backups",
				"--folder",
				"neo-backups/docker",
			]),
		).toEqual({
			source: {
				kind: "share",
				server: "nas.example.org",
				export: "/volume1/backups",
				version: "3",
				folder: "neo-backups/docker",
			},
			snapshot: null,
			yes: false,
		});
		expect(
			parseRestoreSelfArgs([
				"--repo",
				"/mnt/neo/nas/neo-backups/docker",
				"--snapshot",
				"abcdef12",
				"--yes",
			]),
		).toEqual({
			source: { kind: "repo", path: "/mnt/neo/nas/neo-backups/docker" },
			snapshot: "abcdef12",
			yes: true,
		});
		expect(parseRestoreSelfArgs([])).toMatchObject({ source: { kind: "ask" } });
		expect(
			parseRestoreSelfArgs([
				"--share",
				"192.0.2.10:/export",
				"--nfs-version",
				"4.1",
			]),
		).toMatchObject({
			source: { kind: "share", version: "4.1", folder: "neo-backups/docker" },
		});
	});

	test.each([
		[["--password", "secret"], "never given as an argument"],
		[["--password=secret"], "never given as an argument"],
		[["--share", "nas.example.org:/x", "--repo", "/y"], "either --share"],
		[["--repo", "/a/../etc"], "absolute path"],
		[["--repo", "relative"], "absolute path"],
		[["--share", "no-export"], "--share wants"],
		[["--share", "nas.example.org:/x", "--folder", "../up"], "plain folder"],
		[["--folder", "x"], "goes with --share"],
		[["--snapshot", "not hex"], "hexadecimal"],
		[["--snapshot"], "needs a value"],
		[["--nfs-version", "2"], "3, 4, 4.1 or 4.2"],
		[["--bogus"], "Unknown argument"],
	])("refuses %j", (args, why) => {
		const parsed = parseRestoreSelfArgs(args);
		expect(typeof parsed).toBe("string");
		expect(parsed).toContain(why);
	});

	test("the usage is printed with the reason and exits 2", async () => {
		expect(await restoreSelf(["--password", "x"], env, io(), deps())).toBe(
			X.usage,
		);
		expect(err.join("\n")).toContain("Usage: neo backups restore-self");
	});
});

describe("who may run it", () => {
	test("only root; nothing is looked at otherwise", async () => {
		uid = 1000;
		expect(await restoreSelf(["--repo", "/repo"], env, io(), deps())).toBe(
			X.notRoot,
		);
		expect(err[0]).toContain("must run as root");
		expect(restic.calls).toEqual([]);
		expect(systemctl).toEqual([]);
	});

	test("through the neod command too: the words after `backups restore-self` reach it", async () => {
		uid = 1000;
		const cli: CliIo = {
			out: (l) => out.push(l),
			err: (l) => err.push(l),
			readPassword: async () => "unused",
			readRecoveryCode: async () => "unused",
		};
		expect(
			await runNeo(
				["backups", "restore-self", "--repo", "/repo"],
				env,
				cli,
				Date.now,
				{ restoreSelf: deps() },
			),
		).toBe(X.notRoot);
	});

	test("a database that cannot be read counts as having an owner, a missing one does not", () => {
		expect(hasOwner(join(tmpdir(), "neo-no-such-db", "neo.db"))).toBe(false);
		writeFileSync(paths.db, "not a database");
		expect(hasOwner(paths.db)).toBe(true);
	});

	test("a neod that has an owner is refused without --yes, with the warning printed, and nothing changes", async () => {
		const db = openDb(paths.db);
		db.insert(owner)
			.values({
				id: 1,
				username: "owner",
				passwordHash: "x",
				createdAt: 1,
			} as never)
			.run();
		db.$client.close();
		seed();
		expect(hasOwner(paths.db)).toBe(true);
		expect(await restoreSelf(["--repo", "/repo"], env, io(), deps())).toBe(
			X.hasOwner,
		);
		expect(err.join("\n")).toContain("already has an owner");
		expect(err.join("\n")).toContain("--yes");
		expect(restic.calls).toEqual([]);
		expect(text(paths.secretKey)).toBe("fresh key");
		// with --yes it goes on
		expect(
			await restoreSelf(["--repo", "/repo", "--yes"], env, io(), deps()),
		).toBe(X.done);
		expect(text(paths.secretKey)).toBe("restored key");
	});
});

describe("restoring after a total loss", () => {
	test("restores the newest backup of neod from a repository folder and swaps it in", async () => {
		seed(Date.UTC(2026, 11, 13, 2, 30));
		seed(Date.UTC(2026, 11, 14, 2, 30));
		restic.seed({
			tags: ["neo", "item:other"],
			paths: ["/x"],
			time: Date.UTC(2026, 11, 15),
		});
		const code = await restoreSelf(
			["--repo", "/mnt/neo/nas/neo-backups/docker"],
			env,
			io(),
			deps(),
		);
		expect(code).toBe(X.done);
		expect(markerOf(paths.db)).toBe(
			`database of ${Date.UTC(2026, 11, 14, 2, 30)}`,
		);
		expect(text(paths.secretKey)).toBe("restored key");
		expect(text(join(paths.stacksRoot, "app", "compose.yaml"))).toBe(
			"restored compose",
		);
		// the fresh install's own database and key are kept
		const kept = readdirSync(paths.restoredRoot).find((n) =>
			n.startsWith("neo-before-"),
		);
		expect(kept).toBeTruthy();
		expect(
			text(join(paths.restoredRoot, kept as string, "vault-key", "secret.key")),
		).toBe("fresh key");
		expect(
			existsSync(
				join(paths.restoredRoot, kept as string, "database", "neo.db"),
			),
		).toBe(true);
		expect(systemctl.map((c) => c[0])).toContain("stop");
		expect(out.join("\n")).toContain("neod is restored");
		// the repository is only read, the password reached restic through its env file, never an argument
		const restore = restic.calledWith("restore")[0];
		expect(
			restore?.spec.mounts.find((m) => m.target === "/repo")?.readOnly,
		).toBe(true);
		expect(restore?.spec.mounts.find((m) => m.target === "/repo")?.source).toBe(
			"/mnt/neo/nas/neo-backups/docker",
		);
		for (const call of restic.calls) {
			expect(call.password).toBe(PASSWORD);
			expect(call.args.join(" ")).not.toContain(PASSWORD);
			expect(call.spec.args.join(" ")).not.toContain(PASSWORD);
		}
		expect([...out, ...err].join("\n")).not.toContain(PASSWORD);
		// the staging folder is gone after a swap that went through
		expect(readdirSync(join(paths.stagingRoot, "neo-self"))).toEqual([]);
	});

	test("a chosen backup is restored instead of the newest", async () => {
		const older = seed(Date.UTC(2026, 11, 13, 2, 30));
		seed(Date.UTC(2026, 11, 14, 2, 30));
		expect(
			await restoreSelf(
				["--repo", "/r", "--snapshot", older.id.slice(0, 8)],
				env,
				io(),
				deps(),
			),
		).toBe(X.done);
		expect(markerOf(paths.db)).toBe(
			`database of ${Date.UTC(2026, 11, 13, 2, 30)}`,
		);
	});

	test("fifty backups of neod in the repository: the newest is chosen, and an older one can be named", async () => {
		const day = 86_400_000;
		const start = Date.UTC(2026, 10, 1, 2, 30);
		for (let i = 0; i < 50; i++) seed(start + i * day);
		expect(await restoreSelf(["--repo", "/r"], env, io(), deps())).toBe(X.done);
		expect(markerOf(paths.db)).toBe(`database of ${start + 49 * day}`);
		expect(out.join("\n")).toContain("Backups of neod in this repository: 50");
	});

	test("fifty backups of neod: the oldest can be named", async () => {
		const day = 86_400_000;
		const start = Date.UTC(2026, 10, 1, 2, 30);
		const all = Array.from({ length: 50 }, (_, i) => seed(start + i * day));
		expect(
			await restoreSelf(
				["--repo", "/r", "--snapshot", (all[0]?.id ?? "").slice(0, 8)],
				env,
				io(),
				deps(),
			),
		).toBe(X.done);
		expect(markerOf(paths.db)).toBe(`database of ${start}`);
	});

	test("a list of backups that cannot be read is said, and is not 'no backup of neod'", async () => {
		for (let i = 0; i < 5; i++) seed(Date.UTC(2026, 10, 1 + i, 2, 30));
		restic.cutList = 1500;
		expect(await restoreSelf(["--repo", "/r"], env, io(), deps())).toBe(
			X.failed,
		);
		const said = err.join("\n");
		expect(said).toContain("could not be read");
		expect(said).not.toContain("holds no backup");
		expect(text(paths.secretKey)).toBe("fresh key");
		expect(restic.calledWith("restore")).toHaveLength(0);
	});

	test("opens a share: mounts it read-only below a private folder, reads the folder on it, and lets it go", async () => {
		seed();
		const code = await restoreSelf(
			[
				"--share",
				"nas.example.org:/volume1/backups",
				"--folder",
				"neo-backups/docker",
				"--nfs-version",
				"3",
			],
			env,
			io(),
			deps(),
		);
		expect(code).toBe(X.done);
		expect(mounts).toHaveLength(1);
		expect(mounts[0]).toMatchObject({
			server: "nas.example.org",
			export: "/volume1/backups",
			version: "3",
		});
		const repoMount = restic.calls[0]?.spec.mounts.find(
			(m) => m.target === "/repo",
		);
		expect(repoMount?.source).toBe(
			join(mounts[0]?.dir as string, "neo-backups/docker"),
		);
		expect(unmounted).toEqual([mounts[0]?.dir]);
	});

	test("asks where the repository is when nothing was given", async () => {
		seed();
		answers = ["nas.example.org:/volume1/backups", ""];
		expect(await restoreSelf([], env, io(), deps())).toBe(X.done);
		expect(mounts[0]).toMatchObject({ export: "/volume1/backups" });
		expect(
			restic.calls[0]?.spec.mounts.find((m) => m.target === "/repo")?.source,
		).toContain("neo-backups/docker");
		answers = ["/mnt/neo/nas/repo"];
		seed();
		expect(await restoreSelf(["--yes"], env, io(), deps())).toBe(X.done);
	});

	test("without a terminal and without a source it says what to give", async () => {
		const quiet = {
			out: io().out,
			err: io().err,
			readRepoPassword: async () => PASSWORD,
		};
		expect(await restoreSelf([], env, quiet, deps())).toBe(X.usage);
		expect(err.join("\n")).toContain("Say where the repository is");
	});

	test("a share that cannot be mounted ends with its own message and nothing is left behind", async () => {
		const code = await restoreSelf(
			["--share", "nas.example.org:/x"],
			env,
			io(),
			deps({
				mount: async () => {
					throw new Error("mount.nfs: Connection timed out");
				},
			}),
		);
		expect(code).toBe(X.noRepo);
		expect(err.join("\n")).toContain("could not be mounted");
		expect(restic.calls).toEqual([]);
	});

	test("a wrong password, and a folder that is no repository", async () => {
		seed();
		password = "q".repeat(43);
		expect(await restoreSelf(["--repo", "/r"], env, io(), deps())).toBe(
			X.noRepo,
		);
		expect(err.join("\n")).toContain("password does not open");
		err = [];
		restic.repo = null;
		password = PASSWORD;
		expect(await restoreSelf(["--repo", "/r"], env, io(), deps())).toBe(
			X.noRepo,
		);
		expect(err.join("\n")).toContain("no restic repository");
		expect(text(paths.secretKey)).toBe("fresh key");
	});

	test("a password in the wrong form never reaches restic", async () => {
		password = "short";
		expect(await restoreSelf(["--repo", "/r"], env, io(), deps())).toBe(
			X.noRepo,
		);
		expect(restic.calls).toEqual([]);
	});

	test("a repository without a backup of neod, or without the chosen one", async () => {
		expect(await restoreSelf(["--repo", "/r"], env, io(), deps())).toBe(
			X.noBackup,
		);
		expect(err.join("\n")).toContain("no backup of neod");
		seed();
		err = [];
		expect(
			await restoreSelf(
				["--repo", "/r", "--snapshot", "deadbeef"],
				env,
				io(),
				deps(),
			),
		).toBe(X.noBackup);
		expect(err.join("\n")).toContain("deadbeef");
		expect(text(paths.secretKey)).toBe("fresh key");
	});

	test("a backup that holds no database is refused by the swap and the host stays as it is", async () => {
		restic.seed({
			time: Date.UTC(2026, 11, 14),
			tags: ["neo", "item:neo"],
			paths: ["/neo-self/vault-key"],
			files: new Map([["/neo-self/vault-key/secret.key", Buffer.from("k")]]),
		});
		expect(await restoreSelf(["--repo", "/r"], env, io(), deps())).toBe(
			X.failed,
		);
		expect(text(paths.secretKey)).toBe("fresh key");
		expect(systemctl).toEqual([]);
		expect([...out, ...err].join("\n")).toContain("no database");
	});

	test("without the restic image configured it says so", async () => {
		const { NEO_RESTIC_IMAGE: _gone, ...without } = env;
		expect(await restoreSelf(["--repo", "/r"], without, io(), deps())).toBe(
			X.failed,
		);
		expect(err.join("\n")).toContain("NEO_RESTIC_IMAGE");
	});

	test("when neod does not come up with the restored data the old data is put back and the exit code says failed", async () => {
		seed();
		let starts = 0;
		const code = await restoreSelf(
			["--repo", "/r"],
			env,
			io(),
			deps({
				swapDeps: async () => ({
					paths,
					neoUid: process.getuid?.() ?? 0,
					neoGid: process.getgid?.() ?? 0,
					rootUid: process.getuid?.() ?? 0,
					systemctl: async (args) => {
						if (args[0] === "start" && args[1] === "neo.service") starts += 1;
						return { code: 0 };
					},
					healthy: async () => starts > 1,
					sleep: async () => {},
					now: (() => {
						let t = 0;
						return () => (t += 50);
					})(),
					log: () => {},
					settleMs: 0,
					healthWaitMs: 100,
					healthEveryMs: 10,
				}),
			}),
		);
		expect(code).toBe(X.failed);
		expect(text(paths.secretKey)).toBe("fresh key");
		expect(out.join("\n")).toContain("previous data is back");
	});
});

describe("finding the repository on a share without --folder", () => {
	/** A mount that puts a restic repository (its `config` file) in these folders of the share. */
	const sharesWith =
		(...folders: string[]): RestoreSelfDeps["mount"] =>
		async (spec, dir) => {
			mounts.push({ ...spec, dir });
			for (const f of folders) write(join(dir, f, "config"), "restic");
		};
	const usedFolder = () => {
		const source = restic.calls[0]?.spec.mounts.find(
			(m) => m.target === "/repo",
		)?.source;
		return (source ?? "").split("/share/")[1];
	};
	const withLayout = (value: unknown) => {
		const db = openDb(paths.db);
		db.insert(setting)
			.values({ key: "storage.layout", value, updatedAt: 1 })
			.run();
		db.$client.close();
	};
	const layout = {
		v: 1,
		neoShare: "nas",
		homeShare: null,
		labels: {},
		boxFolders: { local: "neo-host" },
	};
	const ARGS = ["--share", "nas.example.org:/volume1/backups"];

	test("without a layout it is the folder from before the storage rule, as always", async () => {
		seed();
		expect(
			await restoreSelf(
				ARGS,
				env,
				io(),
				deps({ mount: sharesWith("neo-backups/docker") }),
			),
		).toBe(X.done);
		expect(usedFolder()).toBe("neo-backups/docker");
	});

	test("with a layout it tries the box's folder first", async () => {
		seed();
		withLayout(layout);
		expect(
			await restoreSelf(
				ARGS,
				env,
				io(),
				deps({
					mount: sharesWith("neo-host/backups/docker", "neo-backups/docker"),
				}),
			),
		).toBe(X.done);
		expect(usedFolder()).toBe("neo-host/backups/docker");
	});

	test("with a layout it falls back to the legacy folder when the new one has no repository", async () => {
		seed();
		withLayout(layout);
		expect(
			await restoreSelf(
				ARGS,
				env,
				io(),
				deps({ mount: sharesWith("neo-backups/docker") }),
			),
		).toBe(X.done);
		expect(usedFolder()).toBe("neo-backups/docker");
	});

	test("a damaged layout row is no layout", async () => {
		seed();
		withLayout({ v: 9 });
		expect(
			await restoreSelf(
				ARGS,
				env,
				io(),
				deps({ mount: sharesWith("neo-backups/docker") }),
			),
		).toBe(X.done);
		expect(usedFolder()).toBe("neo-backups/docker");
	});

	test("on a fresh install (no layout) the one box folder on the share is found", async () => {
		seed();
		expect(
			await restoreSelf(
				ARGS,
				env,
				io(),
				deps({ mount: sharesWith("neo-host/backups/docker") }),
			),
		).toBe(X.done);
		expect(usedFolder()).toBe("neo-host/backups/docker");
		expect(out.join("\n")).toContain("neo-host/backups/docker");
	});

	test("two boxes' repositories: it names them and asks for --folder, and changes nothing", async () => {
		seed();
		expect(
			await restoreSelf(
				ARGS,
				env,
				io(),
				deps({
					mount: sharesWith("box-a/backups/docker", "box-b/backups/docker"),
				}),
			),
		).toBe(X.noRepo);
		const said = err.join("\n");
		expect(said).toContain("box-a/backups/docker");
		expect(said).toContain("box-b/backups/docker");
		expect(said).toContain("--folder");
		expect(restic.calls).toEqual([]);
		expect(text(paths.secretKey)).toBe("fresh key");
		expect(unmounted).toHaveLength(1);
	});

	test("an explicit --folder is used as given, with no looking around", async () => {
		seed();
		withLayout(layout);
		expect(
			await restoreSelf(
				[...ARGS, "--folder", "neo-backups/docker"],
				env,
				io(),
				deps({
					mount: sharesWith("neo-host/backups/docker", "neo-backups/docker"),
				}),
			),
		).toBe(X.done);
		expect(usedFolder()).toBe("neo-backups/docker");
	});

	test("nothing found: it opens the legacy folder and restic says there is no repository", async () => {
		restic.repo = null;
		expect(
			await restoreSelf(ARGS, env, io(), deps({ mount: sharesWith() })),
		).toBe(X.noRepo);
		expect(usedFolder()).toBe("neo-backups/docker");
		expect(err.join("\n")).toContain("no restic repository");
	});
});

describe("running work as another user", () => {
	const processOf = (user: number, group: number) => {
		const calls: string[] = [];
		const ids = {
			geteuid: () => user,
			getegid: () => group,
			getgroups: () => [group, 4, 27],
			setgroups: (ids: number[]) => {
				calls.push(`groups ${ids.join(",")}`);
			},
			seteuid: (id: number) => {
				calls.push(`user ${id}`);
			},
			setegid: (id: number) => {
				calls.push(`group ${id}`);
			},
		};
		return { calls, ids };
	};

	test("takes that user's rights for the work and its own back afterwards", () => {
		const { calls, ids } = processOf(0, 0);
		const done = runAs(
			998,
			997,
			() => {
				calls.push("work");
				return 5;
			},
			ids,
		);
		expect(done).toBe(5);
		expect(calls).toEqual([
			"groups 997",
			"group 997",
			"user 998",
			"work",
			"user 0",
			"group 0",
			"groups 0,4,27",
		]);
	});

	test("takes its own rights back when the work throws", () => {
		const { calls, ids } = processOf(0, 0);
		const work = () => {
			throw new Error("no");
		};
		expect(() => runAs(998, 997, work, ids)).toThrow("no");
		expect(calls).toEqual([
			"groups 997",
			"group 997",
			"user 998",
			"user 0",
			"group 0",
			"groups 0,4,27",
		]);
	});

	test("changes nothing for that user itself", () => {
		const { calls, ids } = processOf(998, 997);
		expect(runAs(998, 997, () => "done", ids)).toBe("done");
		expect(calls).toEqual([]);
	});
});

describe("the advice when a database cannot be prepared", () => {
	test.each(["NOT_A_FILE", "SQLITE_CORRUPT", "SQLITE_NOTADB", "SQLITE_ERROR"])(
		"%s: an older backup",
		(why) => {
			expect(prepareAdvice(why, "/s")).toContain("--snapshot");
		},
	);

	test.each([
		"EACCES",
		"SQLITE_CANTOPEN",
		"SQLITE_READONLY_DIRECTORY",
		"SQLITE_FULL",
	])("%s: the staging folder", (why) => {
		expect(prepareAdvice(why, "/s")).toContain("must be able to write in /s");
	});

	test("an unknown code gets no advice", () => {
		expect(prepareAdvice("UNKNOWN", "/s")).toBe("");
	});
});

describe("making the staging folder", () => {
	const given: string[] = [];
	const own = async (path: string) => {
		given.push(path);
	};

	beforeEach(() => given.splice(0));

	test("what it makes is given away, the folders above included", async () => {
		const root = join(base, "new", "staging");
		await makeStagingRoot(root, 998, 997, own);
		expect(existsSync(root)).toBe(true);
		expect(given).toEqual([root, join(base, "new")]);
	});

	test("a folder that is there already keeps its owner", async () => {
		const root = join(base, "staging");
		mkdirSync(root);
		await makeStagingRoot(root, 998, 997, own);
		expect(given).toEqual([]);
	});
});

describe("the sign-ins of a restored database", () => {
	const AT = Date.UTC(2026, 11, 15, 2, 30);

	test("nobody is signed in after a restore", async () => {
		const bytes = databaseWith((client) => {
			client.exec(`
				insert into owner (id, password_hash, created_at) values ('owner', 'x', 1);
				insert into session (id, token_hash, owner_id, created_at, last_seen_at, expires_at) values ('s1', 't', 'owner', 1, 1, 2);
				insert into login_device (id, token_hash, name, created_at, approved_at, approved_via) values ('d1', 'h', 'Laptop', 1, 1, 'cli');
				insert into app_grant (id, token_hash, kind, person_id, session_id, route_id, host, subject, network, created_at, expires_at, last_seen_at)
					select 'g1', 'g', 'login', id, 's1', 'r', 'wiki.example.com', 's', 'lan', 1, 2, 1 from app_person where kind = 'owner';
			`);
		});
		seed(Date.UTC(2026, 11, 14, 2, 30), {
			"/neo-self/database/neo.db": bytes,
		});
		expect(await restoreSelf(["--repo", "/r"], env, io(), deps())).toBe(X.done);
		expect(rows(paths.db, "select revoked_at from session")).toEqual([
			{ revoked_at: AT },
		]);
		expect(rows(paths.db, "select revoked_at from login_device")).toEqual([
			{ revoked_at: AT },
		]);
		expect(rows(paths.db, "select id from app_grant")).toEqual([]);
		expect(out.join("\n")).toContain("Everybody is signed out");
		expect(out.join("\n")).toContain("sudo neo device approve");
		expect(out.join("\n")).toContain("Claude Code and the iPhone upload");
	});

	test("a database that cannot be prepared changes nothing", async () => {
		seed(Date.UTC(2026, 11, 14, 2, 30), {
			"/neo-self/database/neo.db": "not a database, only some text\n".repeat(
				20,
			),
		});
		expect(await restoreSelf(["--repo", "/r"], env, io(), deps())).toBe(
			X.failed,
		);
		expect(err.join("\n")).toContain(
			"The database of this backup could not be prepared (SQLITE_NOTADB); nothing was changed. Try an older backup with --snapshot.",
		);
		expect(systemctl).toEqual([]);
		expect(text(paths.secretKey)).toBe("fresh key");
		expect(readdirSync(join(paths.stagingRoot, "neo-self"))).toEqual([]);
	});
});
