import { describe, expect, test } from "vitest";
import type { ServerManifest } from "./manifest.js";
import { problemNotes, readProblems } from "./rsync-problems.js";

// What rsync may complain about without failing the whole backup: files it could not read, and the folders of a bind mount that is
// gone. The lines are the ones rsync 3.x prints.

const root = (
	path: string,
	what: ServerManifest["roots"][number]["what"],
): ServerManifest["roots"][number] => ({
	path: path as never,
	what,
	name: null,
});
const BOX = "/mnt/share/app";
const DEPLOY = "/artifacts/k3p9w2xq5v7b1n8c4m6d0zrt";
const ROOTS = [
	root(BOX, "bind"),
	root(DEPLOY, "project-dir"),
	root("/var/lib/docker/volumes/app_data/_data", "volume"),
];
const SHM = `${BOX}/data/000000.d/account.db-shm`;
const summary =
	"rsync error: some files/attrs were not transferred (see previous errors) (code 23) at main.c(1956) [generator=3.5.0]";
// the statistics block of a run; rsyncLogger drops its blank lines
const stats = (files = 4302) => [
	`Number of files: ${files.toLocaleString("en-US")} (reg: ${files - 736}, dir: 736)`,
	"Number of created files: 0",
	"Total file size: 893,281,012 bytes",
	"Total transferred file size: 12,342,134 bytes",
	"sent 26,241 bytes  received 933,051 bytes  127,905.60 bytes/sec",
	"total size is 893,281,012  speedup is 931.19",
];
const mapping = (path: string) =>
	`rsync: [sender] read errors mapping "${path}": Permission denied (13)`;
const gone = (path: string) =>
	`rsync: [sender] link_stat "${path}" failed: No such file or directory (2)`;
const verified = (path: string) =>
	`ERROR: ${path.slice(1)} failed verification -- update discarded.`;

describe("what a copy may leave out and still be a backup", () => {
	test("the lines of a live SQLite file: skipped, the previous copy of it kept", () => {
		const found = readProblems(
			23,
			[mapping(SHM), mapping(SHM), verified(SHM), ...stats(), summary],
			ROOTS,
		);
		expect(found).toEqual({ gone: [], skipped: [SHM], kept: [SHM] });
	});

	test("a gone deployment folder and an unreadable file together", () => {
		const found = readProblems(
			23,
			[gone(DEPLOY), mapping(SHM), ...stats(), summary],
			ROOTS,
		);
		expect(found).toEqual({ gone: [DEPLOY], skipped: [SHM], kept: [] });
	});

	test("the other per-file complaints of rsync", () => {
		const lines = [
			`rsync: [sender] send_files failed to open "${BOX}/a/secret": Permission denied (13)`,
			`rsync: [sender] send_files failed to open "${BOX}/a/busy": Device or resource busy (16)`,
			`rsync: [sender] read errors mapping "${BOX}/b": Input/output error (5)`,
			`rsync: [sender] read errors mapping "${BOX}/b2": Resource temporarily unavailable (11)`,
			`rsync: [sender] readlink_stat("${BOX}/c/link") failed: Permission denied (13)`,
			`rsync: [sender] link_stat "${BOX}/d/file" failed: Permission denied (13)`,
			// a file that vanished between the listing and the copy
			gone(`${BOX}/e/temp`),
			`file has vanished: "${BOX}/f/temp"`,
			"IO error encountered -- skipping file deletion",
			...stats(),
			summary,
		];
		expect(readProblems(23, lines, ROOTS)?.skipped).toEqual([
			`${BOX}/a/secret`,
			`${BOX}/a/busy`,
			`${BOX}/b`,
			`${BOX}/b2`,
			`${BOX}/c/link`,
			`${BOX}/d/file`,
			`${BOX}/e/temp`,
		]);
	});

	test("a gone bind mount alone is as before, with or without statistics", () => {
		expect(readProblems(23, [gone(BOX), summary], ROOTS)).toEqual({
			gone: [BOX],
			skipped: [],
			kept: [],
		});
	});

	test("nothing to tolerate is no verdict", () => {
		expect(readProblems(23, [...stats(), summary], ROOTS)).toBeNull();
		expect(readProblems(0, [mapping(SHM), ...stats()], ROOTS)).toBeNull();
	});
});

describe("what still fails the backup", () => {
	const ok = [mapping(SHM), ...stats(), summary];

	test("any exit code but 23", () => {
		for (const code of [1, 11, 12, 30, 35, 255, null])
			expect(readProblems(code, ok, ROOTS)).toBeNull();
	});

	test("a line it does not know, whatever stands next to the known ones", () => {
		expect(readProblems(23, ["rsync: something odd", ...ok], ROOTS)).toBeNull();
		expect(
			readProblems(
				23,
				[
					mapping(SHM),
					"ERROR: db/data failed verification -- update discarded.",
					...stats(),
					summary,
				],
				ROOTS,
			),
		).toBeNull();
		// the receiving side (this host) is not tolerated: a full disk is a real failure
		expect(
			readProblems(
				23,
				[
					`rsync: [receiver] mkstemp "${BOX}/x" failed: No space left on device (28)`,
					...ok,
				],
				ROOTS,
			),
		).toBeNull();
		// a permission problem that is not a file's: the login, sudo
		expect(
			readProblems(23, ["sudo: a password is required", ...ok], ROOTS),
		).toBeNull();
		// a verification line with an unknown line next to it
		expect(
			readProblems(23, [verified(SHM), "rsync: unexpected", ...stats()], ROOTS),
		).toBeNull();
	});

	test("a folder is not a file: a whole subtree would be missing", () => {
		// the folder cannot be opened or listed
		for (const line of [
			`rsync: [sender] opendir "${BOX}/data/postgres" failed: Permission denied (13)`,
			`rsync: [sender] readdir("${BOX}/data/postgres"): Permission denied (13)`,
		])
			expect(readProblems(23, [line, ...stats(), summary], ROOTS)).toBeNull();
		// a complaint about a path that is a folder (the mirror has one there)
		const isFolder = (path: string) => path === `${BOX}/data/postgres`;
		expect(
			readProblems(
				23,
				[
					`rsync: [sender] link_stat "${BOX}/data/postgres" failed: Permission denied (13)`,
					...stats(),
					summary,
				],
				ROOTS,
				isFolder,
			),
		).toBeNull();
		// the same predicate lets a file through
		expect(
			readProblems(23, [mapping(SHM), ...stats(), summary], ROOTS, isFolder),
		).not.toBeNull();
	});

	test("only reasons of a file that is open or busy pass, whatever the line", () => {
		for (const reason of [
			"Transport endpoint is not connected (107)",
			"Stale file handle (116)",
			"Host is down (112)",
			"Something unheard of (999)",
			"Permission denied",
		])
			for (const line of [
				`rsync: [sender] send_files failed to open "${BOX}/x": ${reason}`,
				`rsync: [sender] read errors mapping "${BOX}/x": ${reason}`,
				`rsync: [sender] link_stat "${BOX}/x" failed: ${reason}`,
				`rsync: [sender] readlink_stat("${BOX}/x") failed: ${reason}`,
			])
				expect(
					readProblems(23, [line, ...stats(), summary], ROOTS),
					line,
				).toBeNull();
		// a vanished file
		expect(
			readProblems(
				23,
				[
					`rsync: [sender] send_files failed to open "${BOX}/x": No such file or directory (2)`,
					...stats(),
					summary,
				],
				ROOTS,
			)?.skipped,
		).toEqual([`${BOX}/x`]);
	});

	test("a path with .. in it is no path below a root, and a root of / has everything below it", () => {
		expect(
			readProblems(
				23,
				[mapping(`${BOX}/../../etc/shadow`), ...stats(), summary],
				ROOTS,
			),
		).toBeNull();
		expect(
			readProblems(
				23,
				[mapping("/etc/shadow"), ...stats(), summary],
				[root("/", "folder"), root("/srv", "folder")],
			)?.skipped,
		).toEqual(["/etc/shadow"]);
	});

	test("a root that cannot be read or is not there", () => {
		const opendir = (path: string) =>
			`rsync: [sender] opendir "${path}" failed: Permission denied (13)`;
		expect(
			readProblems(23, [opendir(BOX), ...stats(), summary], ROOTS),
		).toBeNull();
		expect(
			readProblems(23, [mapping(BOX), ...stats(), summary], ROOTS),
		).toBeNull();
		// a volume is no bind mount: its folder gone is a failure, as before
		expect(
			readProblems(
				23,
				[gone("/var/lib/docker/volumes/app_data/_data"), summary],
				ROOTS,
			),
		).toBeNull();
		// a path that is below none of the roots is not what this backup copies
		expect(
			readProblems(
				23,
				[mapping("/etc/other/file"), ...stats(), summary],
				ROOTS,
			),
		).toBeNull();
		// nothing at all was there: every root is gone
		expect(
			readProblems(
				23,
				[gone(BOX), gone(DEPLOY)],
				[root(BOX, "bind"), root(DEPLOY, "project-dir")],
			),
		).toBeNull();
	});

	test("more than 200 skipped paths, or nothing copied at all", () => {
		const many = (n: number) =>
			Array.from({ length: n }, (_, i) => mapping(`${BOX}/f${i}`));
		expect(
			readProblems(23, [...many(200), ...stats(), summary], ROOTS)?.skipped,
		).toHaveLength(200);
		expect(
			readProblems(23, [...many(201), ...stats(), summary], ROOTS),
		).toBeNull();
		// every file of the copy was skipped
		expect(
			readProblems(23, [...many(3), ...stats(3), summary], ROOTS),
		).toBeNull();
		// no statistics: nothing says the rest was copied
		expect(readProblems(23, [mapping(SHM), summary], ROOTS)).toBeNull();
	});

	test("a list that is full may have dropped a later complaint", () => {
		const lines = Array.from({ length: 1000 }, (_, i) =>
			mapping(`${BOX}/f${i % 150}`),
		);
		expect(readProblems(23, lines, ROOTS)).toBeNull();
	});
});

describe("the words of a run with skipped files", () => {
	test("the count, up to ten paths, and that the earlier copy stays", () => {
		const skipped = Array.from({ length: 12 }, (_, i) => `${BOX}/f${i}`);
		const [note] = problemNotes({ gone: [], skipped, kept: [] });
		expect(note).toContain("12 files were not copied");
		expect(note).toContain("could not be read");
		expect(note).toContain(`${BOX}/f9`);
		expect(note).not.toContain(`${BOX}/f10`);
		expect(note).toContain("and 2 more");
		expect(note).toContain("previous copy of them, if any, is kept");
		expect(note).toContain(
			"Files deleted on the server stay in the backup until a run without skipped files",
		);
		expect(problemNotes({ gone: [], skipped: [SHM], kept: [] })[0]).toContain(
			"1 file was not copied",
		);
	});

	test("a gone folder keeps its old words, a kept file is counted on its own", () => {
		expect(
			problemNotes({ gone: [DEPLOY, BOX], skipped: [], kept: [] }),
		).toEqual([`Not on the server any more, so not copied: ${DEPLOY}, ${BOX}`]);
		const notes = problemNotes({ gone: [], skipped: [SHM], kept: [SHM] });
		expect(notes).toHaveLength(2);
		expect(notes[1]).toContain("changed while it was being copied");
		expect(notes[1]).toContain("previous copy");
	});

	test("nothing to say, nothing said", () => {
		expect(problemNotes({ gone: [], skipped: [], kept: [] })).toEqual([]);
	});
});
