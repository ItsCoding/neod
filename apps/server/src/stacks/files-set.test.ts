import { execFileSync } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	bindExclusions,
	composeTextBindSources,
	type SnapshotRules,
	snapshotSet,
} from "./files-set.js";

let base = "";
let dir = "";
const isRoot = process.getuid?.() === 0;

const put = (path: string, content: string | Buffer = "x", mode?: number) => {
	const full = join(dir, path);
	mkdirSync(dirname(full), { recursive: true });
	writeFileSync(full, content);
	if (mode !== undefined) chmodSync(full, mode);
};

const RULES: SnapshotRules = {
	alwaysExclude: ["compose.yaml", ".env"],
	excludePaths: [],
	maxBytes: 1024 * 1024,
};
const take = async (rules: Partial<SnapshotRules> = {}) => {
	const set = await snapshotSet(dir, { ...RULES, ...rules });
	if (!set.ok) throw new Error(`not ok: ${set.reason}`);
	return set;
};
const paths = (set: { files: { path: string }[] }) =>
	set.files.map((f) => f.path);

beforeEach(() => {
	base = mkdtempSync(join(tmpdir(), "neo-files-set-"));
	dir = join(base, "project");
	mkdirSync(dir);
});
afterEach(() => {
	try {
		chmodSync(join(dir, "locked.txt"), 0o644);
	} catch {
		// not there
	}
	rmSync(base, { recursive: true, force: true });
});

describe("snapshotSet", () => {
	test("lists the regular files below the folder, sorted, with size and the execute bit", async () => {
		put("b.txt", "bb");
		put("a/z.txt", "zzz");
		put("a/run.sh", "#!/bin/sh\n", 0o755);
		const set = await take();
		expect(paths(set)).toEqual(["a/run.sh", "a/z.txt", "b.txt"]);
		expect(set.files.map((f) => [f.size, f.executable])).toEqual([
			[10, true],
			[3, false],
			[2, false],
		]);
		expect(set.bytes).toBe(15);
		expect(set.notVersioned).toEqual([]);
	});

	test("a bind-mounted file and a bind-mounted subtree are left out", async () => {
		put("data/db/file.bin", "live");
		put("data/other.txt", "live");
		put("conf/app.conf", "bound file");
		put("conf/keep.conf", "kept");
		put("src/main.c", "kept");
		const set = await take({ excludePaths: ["data", "conf/app.conf"] });
		expect(paths(set)).toEqual(["conf/keep.conf", "src/main.c"]);
	});

	test("a path that excludes the whole folder leaves nothing", async () => {
		put("a.txt");
		const set = await take({ excludePaths: ["."] });
		expect(set.files).toEqual([]);
	});

	test("compose.yaml and .env at the top are left out, deeper ones are kept", async () => {
		put("compose.yaml", "services: {}");
		put(".env", "SECRET=1");
		put("sub/compose.yaml", "kept");
		put("sub/.env", "kept");
		const set = await take();
		expect(paths(set)).toEqual(["sub/.env", "sub/compose.yaml"]);
	});

	test("a .git folder or file at any depth is left out", async () => {
		put(".git/config", "[core]");
		put("a/.git/HEAD", "ref");
		put("b/.git", "gitdir: ../x");
		put("c/file.txt", "kept");
		const set = await take();
		expect(paths(set)).toEqual(["c/file.txt"]);
	});

	test("a symlink is listed as not versioned and its target is never read", async () => {
		const fifo = join(base, "outside-fifo");
		execFileSync("mkfifo", [fifo]);
		symlinkSync(fifo, join(dir, "to-fifo"));
		put("real.txt", "kept");
		symlinkSync("real.txt", join(dir, "sub-link"));
		mkdirSync(join(dir, "d"));
		symlinkSync(base, join(dir, "d", "to-parent"));
		const set = await take();
		expect(paths(set)).toEqual(["real.txt"]);
		expect(set.notVersioned).toEqual(["d/to-parent", "sub-link", "to-fifo"]);
	});

	test("a FIFO inside the folder is ignored", async () => {
		execFileSync("mkfifo", [join(dir, "pipe")]);
		put("a.txt");
		const set = await take();
		expect(paths(set)).toEqual(["a.txt"]);
		expect(set.notVersioned).toEqual([]);
	});

	// M-1: the walk stops at the cap, it does not list a folder that is far over it before it says so
	test.skipIf(isRoot)(
		"the walk stops as soon as the cap is passed: what comes after it is not even looked at",
		async () => {
			put("a-big.bin", Buffer.alloc(20));
			mkdirSync(join(dir, "z-later"));
			chmodSync(join(dir, "z-later"), 0o000);
			try {
				const set = await snapshotSet(dir, { ...RULES, maxBytes: 10 });
				expect(set).toEqual({
					ok: false,
					reason: "the files are at least 20 bytes (the limit is 10 bytes)",
				});
			} finally {
				chmodSync(join(dir, "z-later"), 0o755);
			}
		},
	);

	test("a folder with more files than the file cap is refused before every file is planned", async () => {
		for (let i = 0; i < 12; i++) put(`f${String(i).padStart(2, "0")}.txt`, "x");
		const set = await snapshotSet(dir, { ...RULES, maxFiles: 10 });
		expect(set).toEqual({
			ok: false,
			reason: "the folder has more than 10 files",
		});
		expect((await snapshotSet(dir, { ...RULES, maxFiles: 12 })).ok).toBe(true);
	});

	test("over the cap there is no set, and the reason names both sizes", async () => {
		put("big.bin", Buffer.alloc(20));
		const small = await snapshotSet(dir, { ...RULES, maxBytes: 10 });
		expect(small).toEqual({
			ok: false,
			reason: "the files are at least 20 bytes (the limit is 10 bytes)",
		});
		put("huge.bin", Buffer.alloc(60 * 1024 * 1024));
		const huge = await snapshotSet(dir, {
			...RULES,
			maxBytes: 50 * 1024 * 1024,
		});
		expect(huge).toEqual({
			ok: false,
			reason: "the files are at least 61 MB (the limit is 50 MB)",
		});
	});

	test.skipIf(isRoot)("an unreadable file says so", async () => {
		put("locked.txt", "secret", 0o000);
		const set = await snapshotSet(dir, RULES);
		expect(set).toEqual({
			ok: false,
			reason: "locked.txt cannot be read (EACCES)",
		});
	});

	test.skipIf(isRoot)("an unreadable folder says so", async () => {
		put("locked/inner.txt");
		chmodSync(join(dir, "locked"), 0o000);
		try {
			const set = await snapshotSet(dir, RULES);
			expect(set).toEqual({
				ok: false,
				reason: "locked cannot be read (EACCES)",
			});
		} finally {
			chmodSync(join(dir, "locked"), 0o755);
		}
	});

	test.skipIf(process.platform !== "linux")(
		"a name that is not valid UTF-8 cannot be versioned",
		async () => {
			writeFileSync(
				Buffer.concat([Buffer.from(`${dir}/`), Buffer.from([0x63, 0xe9])]),
				"x",
			);
			const set = await snapshotSet(dir, RULES);
			expect(set.ok).toBe(false);
			expect((set as { reason: string }).reason).toContain("not valid UTF-8");
		},
	);

	test("the blob id equals `git hash-object` of the same bytes", async () => {
		put("a.txt", "hello\nworld\n");
		put("bin.dat", Buffer.from([0, 1, 2, 255, 254, 0, 7]));
		put("empty", "");
		const set = await take();
		for (const file of set.files) {
			const expected = execFileSync(
				"git",
				["hash-object", "--no-filters", join(dir, file.path)],
				{ encoding: "utf8" },
			).trim();
			expect(file.oid).toBe(expected);
		}
	});

	test("the folder may hold nothing at all", async () => {
		const set = await take();
		expect(set).toEqual({ ok: true, files: [], bytes: 0, notVersioned: [] });
	});
});

describe("bindExclusions", () => {
	test("keeps only sources inside the folder, relative, sorted and without duplicates", () => {
		expect(
			bindExclusions("/srv/stacks/web", [
				"/srv/stacks/web/data",
				"/srv/stacks/web/conf/app.conf/",
				"/srv/stacks/web/./data",
				"/srv/stacks/other/x",
				"/srv/stacks/webx/y",
				"/etc/ssl",
				"/srv/stacks/web/../web/cache",
			]),
		).toEqual(["cache", "conf/app.conf", "data"]);
	});

	test("a source equal to the folder itself excludes everything", () => {
		expect(
			bindExclusions("/srv/stacks/web", [
				"/srv/stacks/web",
				"/srv/stacks/web/",
			]),
		).toEqual(["."]);
	});

	test("a relative source is not a bind source of this folder", () => {
		expect(bindExclusions("/srv/stacks/web", ["data", "./x"])).toEqual([]);
	});
});

describe("composeTextBindSources", () => {
	const text = `services:
  web:
    image: nginx
    volumes:
      - ./data:/data
      - ./conf/app.conf:/etc/app.conf:ro
      - /srv/shared:/shared
      - named:/n
      - \${DATA}:/d
      - type: bind
        source: ./uploads
        target: /u
      - type: volume
        source: vol
        target: /v
  db:
    image: pg
    volumes:
      - ".:/code"
volumes:
  named: {}
`;

	test("reads short and long bind syntax, resolves relative sources against the folder and skips volumes and variables", () => {
		expect(composeTextBindSources(text, "/srv/stacks/web").sort()).toEqual([
			"/srv/shared",
			"/srv/stacks/web",
			"/srv/stacks/web/conf/app.conf",
			"/srv/stacks/web/data",
			"/srv/stacks/web/uploads",
		]);
	});

	test("text that is not compose gives nothing", () => {
		expect(composeTextBindSources(": : [", "/srv/stacks/web")).toEqual([]);
		expect(composeTextBindSources("services: 5", "/srv/stacks/web")).toEqual(
			[],
		);
	});
});

// (neod parses these inside the server process: a broken file must not hold it up)
test("a compose text with a mistake at every step is given up on at once", () => {
	const start = performance.now();
	composeTextBindSources("o: } ".repeat(40_000), "/srv/stacks/a");
	expect(performance.now() - start).toBeLessThan(4500);
});
