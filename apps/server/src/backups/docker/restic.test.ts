import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunOnceSpec } from "@neo/host";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { type FakeSnapshot, realSnapshotEntry } from "./mock-restic.js";
import {
	parseSnapshotList,
	parseSummary,
	RESTIC_LABELS,
	type ResticSetup,
	resticFailure,
	resticRun,
	resticSnapshot,
	resticSnapshots,
	SERVER_LABEL,
	SNAPSHOT_LIST_MAX_BYTES,
	SNAPSHOT_NOT_THERE,
	SnapshotListError,
	stackTag,
} from "./restic.js";

const PASSWORD = "p".repeat(43);
let base: string;
let seen: { spec: RunOnceSpec; env: string; mode: number; dirMode: number }[];
let setup: ResticSetup;

beforeEach(() => {
	base = mkdtempSync(join(tmpdir(), "neo-restic-"));
	seen = [];
	setup = {
		docker: {
			async runOnce(spec) {
				seen.push({
					spec,
					env: readFileSync(spec.envFile as string, "utf8"),
					mode: statSync(spec.envFile as string).mode & 0o777,
					dirMode: statSync(join(spec.envFile as string, "..")).mode & 0o777,
				});
				spec.onLine("hello");
				return { code: 3 };
			},
		},
		image: "restic/restic@sha256:abc",
		repoDir: "/mnt/neo/nas/neo-backups/docker",
		cacheDir: join(base, "cache"),
		scratchDir: base,
		password: PASSWORD,
	};
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

/** The runs of the commands themselves (forget and prune are each preceded by a `restic unlock`). */
const withoutUnlock = () => seen.filter((s) => !s.spec.args.includes("unlock"));

describe("resticRun", () => {
	test("the password goes in a private env file that is gone afterwards", async () => {
		const result = await resticRun(setup, ["snapshots"], { json: true });
		expect(result).toEqual({ code: 3, lines: ["hello"] });
		const [call] = seen;
		expect(call?.env).toBe(`RESTIC_PASSWORD=${PASSWORD}\n`);
		expect(call?.mode).toBe(0o600);
		expect(call?.dirMode).toBe(0o700);
		expect(call?.spec.env).toBeUndefined();
		expect(JSON.stringify(call?.spec.args)).not.toContain(PASSWORD);
		expect(readdirSync(base)).toEqual(["cache"]);
		expect(statSync(setup.cacheDir).mode & 0o777).toBe(0o700);
	});

	test("restic runs without a network, against /repo and /cache, with the repository read-only on request", async () => {
		await resticRun(setup, ["check"], { readOnlyRepo: true });
		await resticRun(setup, ["backup", "/data/x"], {
			mounts: [
				{ source: "v", target: "/data/x", readOnly: true, type: "volume" },
			],
		});
		const [check, backup] = seen;
		expect(check?.spec.network).toBe("none");
		expect(check?.spec.args).toEqual([
			"--repo",
			"/repo",
			"--cache-dir",
			"/cache",
			"--no-lock",
			"check",
		]);
		// a repository that is written to is locked as usual
		expect(backup?.spec.args).not.toContain("--no-lock");
		// neo's own container names this start of neo as its "job": every container of this release has the label
		expect(check?.spec.labels).toEqual({
			...RESTIC_LABELS,
			"dev.neo.job": `server-${RESTIC_LABELS[SERVER_LABEL]}`,
		});
		// a job's containers also name the job (the sweep keeps the ones of a job that still runs)
		await resticRun({ ...setup, jobId: "job-42" }, ["snapshots"]);
		expect(seen.at(-1)?.spec.labels).toEqual({
			...RESTIC_LABELS,
			"dev.neo.job": "job-42",
		});
		expect(RESTIC_LABELS[SERVER_LABEL]).toMatch(/^[0-9a-f]{12}$/);
		expect(check?.spec.mounts).toEqual([
			{
				source: setup.repoDir,
				target: "/repo",
				readOnly: true,
				type: "bind",
			},
			{
				source: setup.cacheDir,
				target: "/cache",
				readOnly: false,
				type: "bind",
			},
		]);
		expect(backup?.spec.mounts[0]?.readOnly).toBe(false);
		expect(backup?.spec.mounts[2]).toEqual({
			source: "v",
			target: "/data/x",
			readOnly: true,
			type: "volume",
		});
	});

	test("a backup runs for hours under restic's shared lock and forget and prune need the exclusive one: each waits for the other instead of failing (review 5, m7)", async () => {
		await resticRun(setup, ["backup", "/vm"]);
		await resticRun(setup, ["forget", "abcd1234"]);
		await resticRun(setup, ["prune"]);
		await resticRun(setup, ["snapshots"]);
		await resticRun(setup, ["restore", "abcd1234"], { readOnlyRepo: true });
		const runs = withoutUnlock();
		const retry = (i: number) => {
			const args = runs[i]?.spec.args ?? [];
			const at = args.indexOf("--retry-lock");
			return at < 0 ? null : args[at + 1];
		};
		expect(retry(0)).toBe("5m");
		expect(retry(1)).toBe("30m");
		expect(retry(2)).toBe("30m");
		// the others take no lock that matters, or none at all (read-only repository: --no-lock)
		expect(retry(3)).toBeNull();
		expect(retry(4)).toBeNull();
		// a global option, before the command
		const args = runs[1]?.spec.args ?? [];
		expect(args.indexOf("--retry-lock")).toBeLessThan(args.indexOf("forget"));
	});

	test("every restic container has its own name, so that an abort can remove it, and a caller can shorten the lock wait (review 6, N-I1)", async () => {
		await resticRun(setup, ["snapshots"]);
		await resticRun(setup, ["snapshots"]);
		await resticRun(setup, ["forget", "abcd1234"], { retryLock: "4m" });
		const names = seen.map((s) => s.spec.name);
		for (const name of names) expect(name).toMatch(/^neo-restic-[0-9a-f]{12}$/);
		expect(new Set(names).size).toBe(4);
		const args = withoutUnlock()[2]?.spec.args ?? [];
		expect(args[args.indexOf("--retry-lock") + 1]).toBe("4m");
	});

	test("forget and prune first remove stale locks (a restic killed by rm -f leaves its lock), in their own named container with the same repository (review 7, N2-m3)", async () => {
		await resticRun(setup, ["forget", "abcd1234"]);
		await resticRun(setup, ["prune"]);
		await resticRun(setup, ["backup", "/vm"]);
		await resticRun(setup, ["snapshots"]);
		const known = ["unlock", "forget", "prune", "backup", "snapshots"];
		const commands = seen.map((s) =>
			s.spec.args.find((a) => known.includes(a)),
		);
		expect(commands).toEqual([
			"unlock",
			"forget",
			"unlock",
			"prune",
			"backup",
			"snapshots",
		]);
		const unlock = seen[0];
		// not --remove-all: only locks restic itself calls stale go (older than 30 minutes, or of a dead process on this host)
		expect(unlock?.spec.args).not.toContain("--remove-all");
		expect(unlock?.spec.args).not.toContain("--no-lock");
		expect(unlock?.spec.name).toMatch(/^neo-restic-[0-9a-f]{12}$/);
		expect(unlock?.spec.name).not.toBe(seen[1]?.spec.name);
		expect(unlock?.spec.mounts).toEqual(seen[1]?.spec.mounts);
		expect(unlock?.env).toBe(`RESTIC_PASSWORD=${PASSWORD}\n`);
		// the unlock's output is not the command's
		const out = await resticRun(setup, ["forget", "abcd1234"]);
		expect(out.lines).toEqual(["hello"]);
	});

	test("the unlock has a bound of its own: a stuck one is given up and the forget still runs; the caller's abort is not swallowed (review 8, N3-m4)", async () => {
		const ran: string[] = [];
		let stuck: () => void = () => {};
		setup.docker = {
			async runOnce(spec) {
				const cmd = spec.args.find((a) => ["unlock", "forget"].includes(a));
				ran.push(cmd ?? "?");
				if (cmd === "unlock")
					await new Promise((_, reject) => {
						spec.signal?.addEventListener("abort", () =>
							reject(new Error("aborted")),
						);
						stuck();
					});
				return { code: 0 };
			},
		};
		const out = await resticRun(setup, ["forget", "abcd1234"], {
			unlockMs: 30,
		});
		expect(out.code).toBe(0);
		expect(ran).toEqual(["unlock", "forget"]);
		// the caller gives up: that is an error, not a reason to go on
		ran.length = 0;
		const caller = new AbortController();
		const unlocking = new Promise<void>((resolve) => {
			stuck = resolve;
		});
		const pending = resticRun(setup, ["forget", "abcd1234"], {
			signal: caller.signal,
			unlockMs: 60_000,
		});
		// not after a time: resticRun writes its files first, and the fake hears only an abort that comes after its call
		await unlocking;
		caller.abort();
		await expect(pending).rejects.toThrow("aborted");
		expect(ran).toEqual(["unlock"]);
	});

	test("a command whose output is the data (restic dump) keeps long lines whole, up to a byte cap, and says when it was cut (review 5, m5)", async () => {
		const long = "x".repeat(5000);
		setup.docker = {
			async runOnce(spec) {
				spec.onLine(long);
				spec.onLine("tail");
				return { code: 0 };
			},
		};
		const plain = await resticRun(setup, [
			"dump",
			"abcd1234",
			"/vm/manifest.json",
		]);
		expect(plain.lines[0]).toHaveLength(2000);
		expect(plain.text).toBeUndefined();
		const raw = await resticRun(setup, ["dump", "abcd1234", "/vm/m.json"], {
			raw: { maxBytes: 100_000 },
		});
		expect(raw.text).toBe(`${long}\ntail\n`);
		expect(raw.truncated).toBe(false);
		const capped = await resticRun(setup, ["dump", "abcd1234", "/vm/m.json"], {
			raw: { maxBytes: 1000 },
		});
		expect(capped.truncated).toBe(true);
		expect(capped.text?.length).toBeLessThanOrEqual(1000);
	});

	test("the cap of a raw read counts bytes, not characters (review 6, N-m10)", async () => {
		// 400 characters of 3 bytes each: 1200 bytes, plus the newline
		const wide = "€".repeat(400);
		setup.docker = {
			async runOnce(spec) {
				spec.onLine(wide);
				return { code: 0 };
			},
		};
		const capped = await resticRun(setup, ["dump", "abcd1234", "/vm/m.json"], {
			raw: { maxBytes: 1000 },
		});
		expect(capped.truncated).toBe(true);
		expect(capped.text).toBe("");
		const fits = await resticRun(setup, ["dump", "abcd1234", "/vm/m.json"], {
			raw: { maxBytes: 1201 },
		});
		expect(fits.truncated).toBe(false);
		expect(Buffer.byteLength(fits.text ?? "")).toBe(1201);
	});

	test("the env file is removed also when docker throws", async () => {
		setup.docker = {
			async runOnce() {
				throw new Error("docker is gone");
			},
		};
		await expect(resticRun(setup, ["check"])).rejects.toThrow("docker is gone");
		expect(readdirSync(base).filter((n) => n.startsWith("restic-"))).toEqual(
			[],
		);
	});

	test.each([
		"short",
		`${"a".repeat(40)}\nRESTIC_REPOSITORY=/etc`,
		`${"a".repeat(40)} --x`,
		"a".repeat(200),
		"",
	])(
		"a password of a wrong form never reaches a file: %j",
		async (password) => {
			await expect(
				resticRun({ ...setup, password }, ["check"]),
			).rejects.toThrow(/wrong form/);
			expect(seen).toEqual([]);
			expect(existsSync(setup.cacheDir)).toBe(false);
		},
	);
});

describe("restic output", () => {
	test("snapshots: an array, null, or noise around it", () => {
		const one = JSON.stringify([
			{
				id: "a".repeat(64),
				time: "2027-01-15T08:00:00.123456Z",
				tags: ["neo", stackTag("app")],
				paths: ["/data/v"],
				excludes: ["*.tmp"],
			},
		]);
		expect(parseSnapshotList(`using temporary cache\n${one}\n`)).toEqual([
			{
				id: "a".repeat(64),
				time: Date.parse("2027-01-15T08:00:00.123Z"),
				tags: ["neo", "stack:app"],
				paths: ["/data/v"],
				excludes: ["*.tmp"],
			},
		]);
		expect(parseSnapshotList("null\n")).toEqual([]);
	});

	test("a list that cannot be read is an error, never an empty list", () => {
		for (const text of [
			"",
			"using temporary cache\n",
			"[not json",
			'{"message_type":"error"}',
			// an entry that is no snapshot
			JSON.stringify([{ id: "bad", time: "not a time" }]),
			// a list that was cut
			JSON.stringify([
				{ id: "a".repeat(64), time: "2027-01-15T08:00:00Z" },
			]).slice(0, -5),
		])
			expect(() => parseSnapshotList(text), text).toThrow(SnapshotListError);
	});

	test("backup summary comes from the last summary message", () => {
		expect(
			parseSummary([
				'{"message_type":"status","percent_done":0.4}',
				'{"message_type":"summary","snapshot_id":"abc123","data_added":10.6}',
			]),
		).toEqual({ snapshotId: "abc123", bytesAdded: 11 });
		expect(parseSummary(["{broken", "text"])).toEqual({
			snapshotId: null,
			bytesAdded: null,
		});
	});

	test("failures are said in plain words", () => {
		expect(resticFailure(["Fatal: wrong password or no key found"], 1)).toBe(
			"The repository password does not open this repository",
		);
		expect(
			resticFailure(
				[
					"Fatal: unable to open config file: Stat: stat /repo/config: no such file or directory",
					"Is there a repository at the following location?",
				],
				1,
			),
		).toBe("There is no restic repository in the backup folder");
		expect(
			resticFailure(
				['{"message_type":"error","error":{"message":"disk full"}}'],
				1,
			),
		).toBe("disk full");
		// the line is cut at 2000 characters when it names a long path: the message at its start is still there
		const long = `{"message_type":"error","error":{"message":"lstat /a: permission \\"denied\\""},"during":"archival","item":"/${"d/".repeat(1200)}`;
		expect(long.length).toBeGreaterThan(2000);
		expect(resticFailure([long.slice(0, 2000)], 3)).toBe(
			'lstat /a: permission "denied"',
		);
		expect(resticFailure(['{"message_type":"error","error":{"mess'], 3)).toBe(
			"restic stopped with code 3",
		);
		expect(resticFailure(["nothing useful"], 12)).toBe(
			"restic stopped with code 12",
		);
		expect(resticFailure(["Fatal: x".padEnd(900, "y")], 1).length).toBe(300);
	});
});

describe("the list of snapshots", () => {
	const snapshot = (n: number): FakeSnapshot => ({
		id: String(n).padStart(8, "0").padEnd(64, "ab"),
		time: Date.parse("2027-01-15T08:00:00Z") + n * 60_000,
		tags: ["neo", stackTag("app"), "item:x"],
		paths: ["/data/v"],
	});
	/** A restic that prints these lines and ends with `code`. */
	const printing = (lines: string[], code = 0): ResticSetup => ({
		...setup,
		docker: {
			async runOnce(spec) {
				for (const line of lines) spec.onLine(line);
				return { code };
			},
		},
	});
	const listOf = (n: number): string =>
		JSON.stringify(
			Array.from({ length: n }, (_, i) => realSnapshotEntry(snapshot(i + 1))),
		);

	test("an entry of restic is longer than 700 characters, so three of them do not fit the 2000 characters resticRun keeps", async () => {
		const line = listOf(3);
		expect(line.length).toBeGreaterThan(2000);
		const kept = await resticRun(printing([line]), ["snapshots"], {
			json: true,
		});
		expect(kept.lines[0]?.length).toBe(2000);
	});

	test("a list recorded from restic 0.18.1 (three backups, one line of 2210 characters) is read whole; its empty list is `[]`", async () => {
		// the file is formatted for reading; restic printed this JSON on one line without spaces
		const recorded = JSON.stringify(
			JSON.parse(
				readFileSync(
					join(import.meta.dirname, "restic-0.18.1-snapshots.json"),
					"utf8",
				),
			),
		);
		expect(recorded).toHaveLength(2210);
		const got = await resticSnapshots(printing([recorded]), []);
		expect(got).toHaveLength(3);
		expect(got[0]).toMatchObject({
			tags: ["neo", "item:server-project-0123456789"],
			paths: ["/tmp/src"],
			bytes: 6,
			addedBytes: 2061,
		});
		expect(await resticSnapshots(printing(["[]"]), [])).toEqual([]);
	});

	test("the whole list is read, however long the line", async () => {
		const got = await resticSnapshots(printing([listOf(50)]), []);
		expect(got.map((s) => s.id)).toEqual(
			Array.from({ length: 50 }, (_, i) => snapshot(i + 1).id),
		);
		expect(got[0]).toMatchObject({
			tags: ["neo", "stack:app", "item:x"],
			bytes: 734_003_200,
			addedBytes: 1_048_576,
		});
	});

	test("none is an empty list; restic failing, a cut line and no list at all are errors", async () => {
		expect(await resticSnapshots(printing(["null"]), [])).toEqual([]);
		await expect(
			resticSnapshots(
				printing(["Fatal: wrong password or no key found"], 1),
				[],
			),
		).rejects.toMatchObject({
			reason: "restic",
			message: "The repository password does not open this repository",
		});
		await expect(
			resticSnapshots(printing([listOf(3).slice(0, 1500)]), []),
		).rejects.toMatchObject({ reason: "unreadable" });
		await expect(
			resticSnapshots(printing(["something else"]), []),
		).rejects.toBeInstanceOf(SnapshotListError);
		// an output over the cap is cut, and a cut list is not read
		await expect(
			resticSnapshots(
				printing([`[${"x".repeat(SNAPSHOT_LIST_MAX_BYTES)}]`]),
				[],
			),
		).rejects.toMatchObject({ reason: "unreadable" });
	});

	test("one snapshot: not there says what the jobs always said, a list that cannot be read says its own", async () => {
		const one = await resticSnapshot(printing([listOf(1)]), snapshot(1).id);
		expect(one.id).toBe(snapshot(1).id);
		await expect(
			resticSnapshot(printing(["null"]), "feedface"),
		).rejects.toThrow(SNAPSHOT_NOT_THERE);
		await expect(
			resticSnapshot(printing(["Fatal: no matching ID found"], 1), "feedface"),
		).rejects.toThrow(SNAPSHOT_NOT_THERE);
		await expect(
			resticSnapshot(printing([listOf(1).slice(0, 300)]), snapshot(1).id),
		).rejects.not.toThrow(SNAPSHOT_NOT_THERE);
	});

	test("it reads the repository without taking its lock", async () => {
		const asked: string[][] = [];
		const s: ResticSetup = {
			...setup,
			docker: {
				async runOnce(spec) {
					asked.push(spec.args ?? []);
					spec.onLine("null");
					return { code: 0 };
				},
			},
		};
		await resticSnapshots(s, ["--tag", "vm:x"]);
		expect(asked[0]).toEqual([
			"--repo",
			"/repo",
			"--cache-dir",
			"/cache",
			"--json",
			"--no-lock",
			"snapshots",
			"--tag",
			"vm:x",
		]);
	});
});
