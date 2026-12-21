import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeEach, describe, expect, test } from "vitest";
import { TEST_BASH } from "./test-bash.js";

// install/tools/home-tidy.sh: runs as the login user, keeps the newest 3 deploys of ~/.neo/deploy (the one in use among them) and
// removes logs of ~/.neo/logs older than 30 days. Run here as the current user on a temporary home, for real.

const INSTALL = fileURLToPath(new URL("../../install/", import.meta.url));
const SCRIPT = `${INSTALL}tools/home-tidy.sh`;
const FOLDERS = `${INSTALL}tools/home-folders.sh`;
const DAY = 24 * 60 * 60;
const isRoot = process.getuid?.() === 0;

const base = mkdtempSync(join(tmpdir(), "neo-home-tidy-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));

let home = "";
let n = 0;
beforeEach(() => {
	n += 1;
	home = join(base, `home-${n}`);
	mkdirSync(join(home, ".neo", "deploy"), { recursive: true });
	mkdirSync(join(home, ".neo", "logs"), { recursive: true });
});

const age = (path: string, days: number) => {
	const then = Date.now() / 1000 - days * DAY;
	utimesSync(path, then, then);
};
const release = (name: string, days: number) => {
	const dir = join(home, ".neo", "deploy", name);
	mkdirSync(join(dir, "neo", "install"), { recursive: true });
	writeFileSync(join(dir, "neo", "install", "install.sh"), "#!/bin/sh\n");
	age(dir, days);
	return dir;
};
const deployed = () => readdirSync(join(home, ".neo", "deploy")).sort();
const tidy = (from: string) => {
	// the same way install.sh feeds it: the script on stdin
	const run = spawnSync(TEST_BASH, ["-s", "--", home, from], {
		input: readFileSync(SCRIPT),
		encoding: "utf8",
	});
	expect(run.status, run.stderr).toBe(0);
	return run;
};

describe("install/tools/home-tidy.sh: deploy", () => {
	test("keeps exactly the 3 newest and removes the rest", () => {
		const names = ["neo-1", "neo-2", "neo-3", "neo-4", "neo-5"];
		names.forEach((name, i) => {
			release(name, 10 - i); // neo-5 is the newest
		});
		const run = tidy(join(home, ".neo", "deploy", "neo-5", "neo"));
		expect(deployed()).toEqual(["neo-3", "neo-4", "neo-5"]);
		expect(run.stdout).toContain("removed");
	});

	test("the folder the install runs from is kept even when it is not among the newest", () => {
		release("neo-old", 100);
		release("neo-a", 3);
		release("neo-b", 2);
		release("neo-c", 1);
		tidy(join(home, ".neo", "deploy", "neo-old", "neo"));
		expect(deployed()).toEqual(["neo-b", "neo-c", "neo-old"]);
	});

	test("a release started through a link is recognised by its real folder and kept", () => {
		release("neo-old", 100);
		release("neo-a", 3);
		release("neo-b", 2);
		release("neo-c", 1);
		const latest = join(home, ".neo", "deploy", "latest");
		symlinkSync(join(home, ".neo", "deploy", "neo-old"), latest);
		tidy(join(latest, "neo"));
		expect(deployed()).toEqual(["latest", "neo-b", "neo-c", "neo-old"]);
	});

	test("also tidies a tarball next to the folders (an entry is an entry)", () => {
		release("neo-1", 9);
		release("neo-2", 8);
		release("neo-3", 7);
		const tarball = join(home, ".neo", "deploy", "neo-0.tar.xz");
		writeFileSync(tarball, "x");
		age(tarball, 20);
		tidy(join(home, ".neo", "deploy", "neo-3", "neo"));
		expect(deployed()).toEqual(["neo-1", "neo-2", "neo-3"]);
	});

	test("keeps fewer than 4 entries as they are", () => {
		release("neo-1", 9);
		release("neo-2", 8);
		tidy(join(home, ".neo", "deploy", "neo-2", "neo"));
		expect(deployed()).toEqual(["neo-1", "neo-2"]);
	});

	test("leaves entries that are not named neo-<plain characters>", () => {
		release("neo-1", 50);
		release("neo-2", 40);
		release("neo-3", 30);
		release("neo-4", 20);
		release("notes", 60);
		release("neo-with space", 70);
		release("neo-x;y", 80);
		tidy(join(home, ".neo", "deploy", "neo-4", "neo"));
		expect(deployed()).toEqual([
			"neo-2",
			"neo-3",
			"neo-4",
			"neo-with space",
			"neo-x;y",
			"notes",
		]);
	});

	test("ignores links: not counted, not followed, not removed through", () => {
		const target = join(base, `precious-${n}`);
		mkdirSync(target);
		writeFileSync(join(target, "keep.txt"), "keep");
		symlinkSync(target, join(home, ".neo", "deploy", "neo-link"));
		release("neo-1", 9);
		release("neo-2", 8);
		release("neo-3", 7);
		release("neo-4", 6);
		tidy(join(home, ".neo", "deploy", "neo-4", "neo"));
		expect(deployed()).toEqual(["neo-2", "neo-3", "neo-4", "neo-link"]);
		expect(
			lstatSync(join(home, ".neo", "deploy", "neo-link")).isSymbolicLink(),
		).toBe(true);
		expect(readFileSync(join(target, "keep.txt"), "utf8")).toBe("keep");
	});

	test("a link inside an old release is removed as a link, never followed", () => {
		const target = join(base, `precious-inside-${n}`);
		mkdirSync(target);
		writeFileSync(join(target, "keep.txt"), "keep");
		const old = release("neo-0", 90);
		symlinkSync(target, join(old, "outside"));
		age(old, 90); // adding the link changed its date
		release("neo-1", 9);
		release("neo-2", 8);
		release("neo-3", 7);
		tidy(join(home, ".neo", "deploy", "neo-3", "neo"));
		expect(deployed()).toEqual(["neo-1", "neo-2", "neo-3"]);
		expect(readFileSync(join(target, "keep.txt"), "utf8")).toBe("keep");
	});

	test.skipIf(!isRoot)(
		"leaves entries that another user owns (as root: made so here)",
		() => {
			const foreign = release("neo-foreign", 99);
			spawnSync("chown", ["-R", "4242:4242", foreign]);
			release("neo-1", 9);
			release("neo-2", 8);
			release("neo-3", 7);
			tidy(join(home, ".neo", "deploy", "neo-3", "neo"));
			expect(deployed()).toContain("neo-foreign");
		},
	);

	test("does nothing in deploy when the install runs from somewhere else", () => {
		for (let i = 1; i <= 6; i++) release(`neo-${i}`, 20 - i);
		const elsewhere = join(base, `release-elsewhere-${n}`, "neo");
		mkdirSync(elsewhere, { recursive: true });
		tidy(elsewhere);
		expect(deployed()).toHaveLength(6);
		// a path that only starts like the folder is not below it
		tidy(`${join(home, ".neo", "deploy")}-other/neo-6/neo`);
		expect(deployed()).toHaveLength(6);
		tidy("");
		expect(deployed()).toHaveLength(6);
	});

	test("does nothing through a link in place of ~/.neo/deploy", () => {
		rmSync(join(home, ".neo", "deploy"), { recursive: true });
		const elsewhere = join(base, `deploy-elsewhere-${n}`);
		mkdirSync(elsewhere);
		for (let i = 1; i <= 5; i++) {
			mkdirSync(join(elsewhere, `neo-${i}`));
			age(join(elsewhere, `neo-${i}`), 20 - i);
		}
		symlinkSync(elsewhere, join(home, ".neo", "deploy"));
		tidy(join(home, ".neo", "deploy", "neo-5", "neo"));
		expect(readdirSync(elsewhere)).toHaveLength(5);
	});

	test("does nothing when ~/.neo is a link", () => {
		rmSync(join(home, ".neo"), { recursive: true });
		const elsewhere = join(base, `neo-elsewhere-${n}`);
		mkdirSync(join(elsewhere, "logs"), { recursive: true });
		const log = join(elsewhere, "logs", "old.log");
		writeFileSync(log, "x");
		age(log, 90);
		symlinkSync(elsewhere, join(home, ".neo"));
		tidy("");
		expect(existsSync(log)).toBe(true);
	});

	test("a home that is not absolute is refused", () => {
		const run = spawnSync(TEST_BASH, ["-s", "--", "relative", ""], {
			input: readFileSync(SCRIPT),
			encoding: "utf8",
		});
		expect(run.status).toBe(2);
	});
});

describe("install/tools/home-tidy.sh: logs", () => {
	const logs = () => join(home, ".neo", "logs");

	test("removes plain files older than 30 days and keeps newer ones", () => {
		const old = join(logs(), "old.log");
		const edge = join(logs(), "edge.log");
		const fresh = join(logs(), "fresh.log");
		writeFileSync(old, "x");
		writeFileSync(edge, "x");
		writeFileSync(fresh, "x");
		age(old, 31);
		age(edge, 29);
		age(fresh, 0);
		tidy("");
		expect(existsSync(old)).toBe(false);
		expect(existsSync(edge)).toBe(true);
		expect(existsSync(fresh)).toBe(true);
	});

	test("does not leave the file system of ~/.neo/logs (find -xdev is in the script)", () => {
		expect(readFileSync(SCRIPT, "utf8")).toMatch(/find -P "\$logs" -xdev /);
	});

	test("an old file in a subfolder goes, the subfolder stays; a link is never followed", () => {
		mkdirSync(join(logs(), "sub"));
		const nested = join(logs(), "sub", "old.log");
		writeFileSync(nested, "x");
		age(nested, 60);
		const outside = join(base, `outside-log-${n}.log`);
		writeFileSync(outside, "keep");
		age(outside, 60);
		const link = join(logs(), "link.log");
		symlinkSync(outside, link);
		tidy("");
		expect(existsSync(nested)).toBe(false);
		expect(existsSync(join(logs(), "sub"))).toBe(true);
		expect(lstatSync(link).isSymbolicLink()).toBe(true);
		expect(readFileSync(outside, "utf8")).toBe("keep");
	});

	test("does not enter a link in place of ~/.neo/logs", () => {
		rmSync(logs(), { recursive: true });
		const elsewhere = join(base, `logs-elsewhere-${n}`);
		mkdirSync(elsewhere);
		const log = join(elsewhere, "old.log");
		writeFileSync(log, "x");
		age(log, 60);
		symlinkSync(elsewhere, logs());
		tidy("");
		expect(existsSync(log)).toBe(true);
	});

	test.skipIf(isRoot)(
		"an unwritable old file is reported, not a failure of the script",
		() => {
			mkdirSync(join(logs(), "locked"));
			const stuck = join(logs(), "locked", "old.log");
			writeFileSync(stuck, "x");
			age(stuck, 60);
			chmodSync(join(logs(), "locked"), 0o500);
			try {
				tidy("");
				expect(existsSync(stuck)).toBe(true);
			} finally {
				chmodSync(join(logs(), "locked"), 0o700);
			}
		},
	);
});

describe("install/tools/home-folders.sh", () => {
	const folders = (path: string) => {
		const run = spawnSync(TEST_BASH, ["-s", "--", path], {
			input: readFileSync(FOLDERS),
			encoding: "utf8",
		});
		return run;
	};
	const mode = (path: string) => lstatSync(path).mode & 0o777;

	test("makes Documents, Downloads, Pictures and ~/.neo/{deploy,logs,uploads} (0700) once", () => {
		const fresh = join(base, `fresh-${n}`);
		mkdirSync(fresh);
		const first = folders(fresh);
		expect(first.status, first.stderr).toBe(0);
		for (const name of ["Documents", "Downloads", "Pictures"]) {
			expect(lstatSync(join(fresh, name)).isDirectory()).toBe(true);
		}
		for (const name of ["", "deploy", "logs", "uploads"]) {
			const path = join(fresh, ".neo", name);
			expect(lstatSync(path).isDirectory()).toBe(true);
			expect(mode(path)).toBe(0o700);
		}
		expect(first.stdout.split("\n").filter(Boolean)).toHaveLength(7);
		const second = folders(fresh);
		expect(second.status).toBe(0);
		expect(second.stdout).toBe("");
		expect(second.stderr).toBe("");
	});

	test("an existing folder and what is in it are left alone, an existing mode too", () => {
		const own = join(base, `own-${n}`);
		mkdirSync(join(own, "Pictures"), { recursive: true });
		writeFileSync(join(own, "Pictures", "a.jpg"), "x");
		chmodSync(join(own, "Pictures"), 0o750);
		mkdirSync(join(own, ".neo"), { recursive: true, mode: 0o755 });
		chmodSync(join(own, ".neo"), 0o755);
		folders(own);
		expect(readFileSync(join(own, "Pictures", "a.jpg"), "utf8")).toBe("x");
		expect(mode(join(own, "Pictures"))).toBe(0o750);
		expect(mode(join(own, ".neo"))).toBe(0o755);
		expect(existsSync(join(own, "Documents"))).toBe(true);
		expect(existsSync(join(own, ".neo", "uploads"))).toBe(true);
	});

	test("a link named like one of the folders stays as it is, also when it points nowhere", () => {
		const own = join(base, `links-${n}`);
		mkdirSync(own);
		const elsewhere = join(base, `pictures-elsewhere-${n}`);
		mkdirSync(elsewhere);
		symlinkSync(elsewhere, join(own, "Pictures"));
		symlinkSync(join(base, "nowhere"), join(own, "Downloads"));
		folders(own);
		expect(lstatSync(join(own, "Pictures")).isSymbolicLink()).toBe(true);
		expect(lstatSync(join(own, "Downloads")).isSymbolicLink()).toBe(true);
		expect(readdirSync(elsewhere)).toEqual([]);
		expect(existsSync(join(own, "Documents"))).toBe(true);
	});

	test("a link in place of ~/.neo is not entered", () => {
		const own = join(base, `neo-link-${n}`);
		mkdirSync(own);
		const elsewhere = join(base, `neo-link-target-${n}`);
		mkdirSync(elsewhere);
		symlinkSync(elsewhere, join(own, ".neo"));
		const run = folders(own);
		expect(run.status).toBe(0);
		expect(readdirSync(elsewhere)).toEqual([]);
		expect(run.stderr).toContain("not a plain folder");
	});

	test("a home that is a link, or not a folder, or not absolute makes nothing", () => {
		const target = join(base, `home-target-${n}`);
		mkdirSync(target);
		const link = join(base, `home-link-${n}`);
		symlinkSync(target, link);
		expect(folders(link).status).toBe(0);
		expect(readdirSync(target)).toEqual([]);
		expect(folders(join(base, "no-such-home")).status).toBe(0);
		expect(folders("relative").status).toBe(2);
		expect(folders("").status).toBe(2);
	});
});
