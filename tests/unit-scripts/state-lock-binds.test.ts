import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { TEST_BASH } from "./test-bash.js";

// install/state-lock/binds.sh against stand-in mount, mountpoint, e2fsck, swapon and systemctl (tests/unit-scripts/bin/state-lock):
// the order of the binds, the file bind of neo.env, a missing source changing nothing, and `check`.

const INSTALL = fileURLToPath(new URL("../../install", import.meta.url));
const STUBS = fileURLToPath(new URL("./bin/state-lock", import.meta.url));
const BINDS = join(INSTALL, "state-lock/binds.sh");

/** [kind, target] of the real list, in its order. */
const entries = (): [string, string][] =>
	readFileSync(join(INSTALL, "state-lock/binds.list"), "utf8")
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => l !== "" && !l.startsWith("#"))
		.map((l) => l.split(/\s+/) as [string, string]);

let base: string;
beforeAll(() => {
	base = mkdtempSync(join(tmpdir(), "neo-state-binds-"));
});
afterAll(() => {
	rmSync(base, { recursive: true, force: true });
});

function put(root: string, path: string, content = "") {
	mkdirSync(dirname(join(root, path)), { recursive: true });
	writeFileSync(join(root, path), content);
}

function fixture(
	opts: {
		volumeMounted?: boolean;
		sources?: boolean;
		skipSource?: string;
		swapfile?: boolean;
		shareUnits?: boolean;
		/**
		 * The volume's record of the binds it was made with (/srv/neo-state/binds.created): the targets listed, "all" of the bind list,
		 * "none" (no file). Default: all but the skipped source, i.e. the skipped one is a bind that a newer release added.
		 */
		record?: string[] | "all" | "none";
	} = {},
) {
	const root = mkdtempSync(join(base, "r-"));
	const state = mkdtempSync(join(base, "s-"));
	writeFileSync(join(state, "calls"), "");
	writeFileSync(
		join(state, "mounts"),
		opts.volumeMounted === false ? "" : `${root}/srv/neo-state\n`,
	);
	put(root, "dev/mapper/neo-state", "");
	if (opts.sources !== false) {
		for (const [kind, target] of entries()) {
			if (target === opts.skipSource) continue;
			const src = `srv/neo-state/binds${target}`;
			if (kind === "dir") mkdirSync(join(root, src), { recursive: true });
			else put(root, src, "NEO_FEATURES=home\n");
		}
	}
	mkdirSync(join(root, "run/neo-unlock"), { recursive: true });
	if (opts.record !== "none") {
		const targets =
			opts.record === "all"
				? entries().map(([, t]) => t)
				: Array.isArray(opts.record)
					? opts.record
					: entries()
							.map(([, t]) => t)
							.filter((t) => t !== opts.skipSource);
		put(root, "srv/neo-state/binds.created", `${targets.join("\n")}\n`);
	}
	if (opts.swapfile) put(root, "srv/neo-state/swapfile", "x");
	if (opts.shareUnits) {
		put(root, "srv/neo-state/systemd/mnt-neo-secretshare.mount", "[Mount]\n");
		put(
			root,
			"srv/neo-state/systemd/mnt-neo-secretshare.automount",
			"[Automount]\n",
		);
	}
	const run = (
		cmd: string,
		extra: Record<string, string> = {},
		bindList?: string,
	) => {
		const r = spawnSync(TEST_BASH, [BINDS, cmd], {
			encoding: "utf8",
			env: {
				PATH: `${STUBS}:${process.env.PATH}`,
				NEO_STATE_LOCK_ROOT: root,
				STUB_STATE: state,
				...(bindList ? { NEO_BIND_LIST: bindList } : {}),
				...extra,
			},
		});
		const calls = readFileSync(join(state, "calls"), "utf8")
			.split("\n")
			.filter(Boolean);
		const mounts = readFileSync(join(state, "mounts"), "utf8")
			.split("\n")
			.filter(Boolean);
		return { ...r, calls, mounts };
	};
	return { root, state, run };
}

describe("a write of neo.env that stopped half way (install/host/set-name.sh)", () => {
	const ENV = "srv/neo-state/binds/etc/neo/neo.env";
	const WHOLE = "NEO_FEATURES=home\nNEO_ORIGINS=http://attic:8080\n";

	test.each([
		["emptied", ""],
		["cut off", "NEO_FEAT"],
		["left with zero bytes", "\0\0\0\0"],
	])(
		"%s: binds.sh puts the whole copy in before anything is bound",
		(_, left) => {
			const f = fixture();
			writeFileSync(join(f.root, ENV), left);
			writeFileSync(join(f.root, `${ENV}.neo-keep`), WHOLE);
			const r = f.run("up");
			expect(r.status, r.stderr).toBe(0);
			expect(readFileSync(join(f.root, ENV), "utf8")).toBe(WHOLE);
			expect(existsSync(join(f.root, `${ENV}.neo-keep`))).toBe(false);
		},
	);

	test("a file that was written since keeps what it holds, and what was left is put aside", () => {
		const f = fixture();
		const since = "NEO_FEATURES=home,docker\n";
		writeFileSync(join(f.root, ENV), since);
		writeFileSync(join(f.root, `${ENV}.neo-keep`), WHOLE);
		writeFileSync(join(f.root, `${ENV}.neo-keep.part`), "NEO_");
		const r = f.run("up");
		expect(r.status, r.stderr).toBe(0);
		expect(readFileSync(join(f.root, ENV), "utf8")).toBe(since);
		expect(existsSync(join(f.root, `${ENV}.neo-keep`))).toBe(false);
		expect(existsSync(join(f.root, `${ENV}.neo-keep.part`))).toBe(false);
		// it may be the only whole copy, of a file that was cut and then written to
		expect(readFileSync(join(f.root, `${ENV}.neo-keep.aside`), "utf8")).toBe(
			WHOLE,
		);
	});

	test("a copy of a write that had ended is taken away", () => {
		const f = fixture();
		writeFileSync(join(f.root, ENV), WHOLE);
		writeFileSync(join(f.root, `${ENV}.neo-keep`), WHOLE);
		const r = f.run("up");
		expect(r.status, r.stderr).toBe(0);
		expect(existsSync(join(f.root, `${ENV}.neo-keep`))).toBe(false);
		expect(existsSync(join(f.root, `${ENV}.neo-keep.aside`))).toBe(false);
	});
});

describe("binds.sh up", () => {
	test("binds every entry in list order, as a bind of its source in the volume, and makes missing targets", () => {
		const f = fixture();
		const r = f.run("up");
		expect(r.status, r.stderr).toBe(0);
		const binds = r.calls.filter((c) => c.startsWith("mount --bind"));
		expect(binds).toEqual(
			entries().map(
				([, t]) =>
					`mount --bind ${f.root}/srv/neo-state/binds${t} ${f.root}${t}`,
			),
		);
		// a parent before its children (the real list) and the one file bind is the neo.env file
		const neoEnv = binds.find((b) => b.endsWith("/etc/neo/neo.env"));
		expect(neoEnv).toBe(
			`mount --bind ${f.root}/srv/neo-state/binds/etc/neo/neo.env ${f.root}/etc/neo/neo.env`,
		);
		expect(existsSync(join(f.root, "etc/neo/neo.env"))).toBe(true);
		for (const [kind, t] of entries())
			if (kind === "dir") expect(existsSync(join(f.root, t)), t).toBe(true);
		// the journal is moved into the volume's /var/log at the end
		expect(r.calls.slice(-2)).toEqual([
			"systemd-tmpfiles --create --prefix=/var/log/journal",
			"journalctl --flush",
		]);
	});

	test("journald lets go of /var/log on the root before the bind of /var/log, and flushes after it (review I3)", () => {
		const f = fixture();
		const r = f.run("up");
		const relinquish = r.calls.indexOf("journalctl --relinquish-var");
		const bindLog = r.calls.findIndex(
			(c) => c.startsWith("mount --bind ") && c.endsWith(` ${f.root}/var/log`),
		);
		const flush = r.calls.indexOf("journalctl --flush");
		expect(relinquish).toBeGreaterThanOrEqual(0);
		expect(bindLog).toBeGreaterThan(relinquish);
		expect(flush).toBeGreaterThan(bindLog);
	});

	test("a failed --relinquish-var does not stop the unlock", () => {
		const f = fixture();
		writeFileSync(join(f.state, "journalctl-fails"), "--relinquish-var");
		const r = f.run("up");
		expect(r.status, r.stderr).toBe(0);
		expect(r.stdout).toContain("relinquish");
	});

	test("a bind target that has no source yet (a line new in binds.list) gets one in the volume and the boot goes on (review I9)", () => {
		const f = fixture({ skipSource: "/var/lib/libvirt" });
		put(f.root, "var/lib/libvirt/images.xml", "<root content>");
		const r = f.run("up");
		expect(r.status, r.stderr).toBe(0);
		expect(r.stdout).toContain(
			`created the source ${f.root}/srv/neo-state/binds/var/lib/libvirt for /var/lib/libvirt`,
		);
		// created inside the volume, seeded with what the root held there, and bound like the others
		const src = join(f.root, "srv/neo-state/binds/var/lib/libvirt");
		expect(readFileSync(join(src, "images.xml"), "utf8")).toBe(
			"<root content>",
		);
		expect(r.calls.filter((c) => c.startsWith("mount --bind"))).toHaveLength(
			entries().length,
		);
		expect(r.mounts).toContain(`${f.root}/var/lib/libvirt`);
	});

	test("a missing file source (neo.env) is created too: from the root's file when there is one, empty otherwise", () => {
		const withRoot = fixture({ skipSource: "/etc/neo/neo.env" });
		put(withRoot.root, "etc/neo/neo.env", "NEO_PORT=8081\n");
		expect(withRoot.run("up").status).toBe(0);
		expect(
			readFileSync(
				join(withRoot.root, "srv/neo-state/binds/etc/neo/neo.env"),
				"utf8",
			),
		).toBe("NEO_PORT=8081\n");
		const without = fixture({ skipSource: "/etc/neo/neo.env" });
		expect(without.run("up").status).toBe(0);
		expect(
			readFileSync(
				join(without.root, "srv/neo-state/binds/etc/neo/neo.env"),
				"utf8",
			),
		).toBe("");
	});

	test("a source that was already there is never touched or re-seeded", () => {
		const f = fixture();
		put(f.root, "srv/neo-state/binds/var/lib/neo/neo.db", "the real database");
		put(f.root, "var/lib/neo/stale", "root leftover");
		expect(f.run("up").status).toBe(0);
		expect(
			readFileSync(
				join(f.root, "srv/neo-state/binds/var/lib/neo/neo.db"),
				"utf8",
			),
		).toBe("the real database");
		expect(
			existsSync(join(f.root, "srv/neo-state/binds/var/lib/neo/stale")),
		).toBe(false);
	});

	test("a source that the volume's record lists and that is gone fails closed, names the path, and creates and binds nothing", () => {
		for (const target of [
			"/var/lib/neo",
			"/var/lib/docker",
			"/var/lib/libvirt",
			"/etc/neo/neo.env",
		]) {
			const f = fixture({ skipSource: target, record: "all" });
			const r = f.run("up");
			expect(r.status, target).not.toBe(0);
			expect(r.stderr).toContain(`missing source`);
			expect(r.stderr).toContain(target);
			expect(r.stderr).toContain("binds.created");
			expect(r.calls.filter((c) => c !== "flock 9")).toEqual([]);
			expect(r.mounts).toEqual([`${f.root}/srv/neo-state`]);
			expect(existsSync(join(f.root, `srv/neo-state/binds${target}`))).toBe(
				false,
			);
			expect(existsSync(join(f.root, "var/lib/neo"))).toBe(false);
			// the lock page and neo-unlock read why from /run/neo-unlock/binds-failed
			expect(
				readFileSync(join(f.root, "run/neo-unlock/binds-failed"), "utf8"),
			).toBe(`missing source: ${target}\n`);
		}
	});

	test("several lost sources are all named, and a new one is not created either while any recorded one is lost", () => {
		const f = fixture({
			skipSource: "/var/lib/docker",
			record: entries()
				.map(([, t]) => t)
				.filter((t) => t !== "/var/lib/libvirt"),
		});
		rmSync(join(f.root, "srv/neo-state/binds/var/lib/libvirt"), {
			recursive: true,
		});
		const r = f.run("up");
		expect(r.status).not.toBe(0);
		// libvirt is not in the record (new), docker is (lost): only docker blocks, and libvirt's source is not made
		expect(r.stderr).toContain("/var/lib/docker");
		expect(
			existsSync(join(f.root, "srv/neo-state/binds/var/lib/libvirt")),
		).toBe(false);
	});

	test("a volume without any record cannot tell a new bind from a lost one: a missing source fails closed", () => {
		const f = fixture({ skipSource: "/var/lib/docker", record: "none" });
		const r = f.run("up");
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("/var/lib/docker");
		expect(r.calls.filter((c) => c !== "flock 9")).toEqual([]);
	});

	test("a source that is not in the record (a bind a newer release added) is created, logged and appended to the record", () => {
		const f = fixture({ skipSource: "/var/lib/logrotate" });
		const record = join(f.root, "srv/neo-state/binds.created");
		expect(readFileSync(record, "utf8")).not.toContain("/var/lib/logrotate");
		const r = f.run("up");
		expect(r.status, r.stderr).toBe(0);
		expect(r.stdout).toContain("created the source");
		expect(readFileSync(record, "utf8").split("\n")).toContain(
			"/var/lib/logrotate",
		);
		// and from now on it is a recorded bind: losing it fails closed
		rmSync(join(f.root, "srv/neo-state/binds/var/lib/logrotate"), {
			recursive: true,
		});
		const again = fixture({ skipSource: "/var/lib/logrotate", record: "all" });
		expect(again.run("up").status).not.toBe(0);
	});

	test("a healthy volume without a record gets one from the list at its first up, and nothing is listed twice", () => {
		const f = fixture({ record: "none" });
		const record = join(f.root, "srv/neo-state/binds.created");
		expect(f.run("up").status).toBe(0);
		const lines = readFileSync(record, "utf8").split("\n").filter(Boolean);
		expect(lines).toEqual(entries().map(([, t]) => t));
		f.run("up");
		expect(readFileSync(record, "utf8").split("\n").filter(Boolean)).toEqual(
			lines,
		);
	});

	test("a good up removes an old failure note", () => {
		const f = fixture();
		writeFileSync(
			join(f.root, "run/neo-unlock/binds-failed"),
			"missing source: /var/lib/neo\n",
		);
		expect(f.run("up").status).toBe(0);
		expect(existsSync(join(f.root, "run/neo-unlock/binds-failed"))).toBe(false);
	});

	test("real errors still fail closed and change nothing: a volume without a binds folder, a source of the wrong type", () => {
		const bare = fixture({ sources: false });
		const r = bare.run("up");
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("is not a state volume");
		expect(r.calls.filter((c) => c !== "flock 9")).toEqual([]);
		expect(r.mounts).toEqual([`${bare.root}/srv/neo-state`]);

		const wrong = fixture();
		rmSync(join(wrong.root, "srv/neo-state/binds/etc/neo/neo.env"));
		mkdirSync(join(wrong.root, "srv/neo-state/binds/etc/neo/neo.env"));
		const w = wrong.run("up");
		expect(w.status).not.toBe(0);
		expect(w.stderr).toContain("exists but is not a file");
		expect(w.calls.filter((c) => c !== "flock 9")).toEqual([]);
		expect(existsSync(join(wrong.root, "var/lib/neo"))).toBe(false);
	});

	test("a bad kind in the list fails and changes nothing", () => {
		const f = fixture();
		put(f.root, "bad.list", "pipe /var/lib/neo\n");
		const r = f.run("up", {}, join(f.root, "bad.list"));
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("bad kind");
		expect(r.calls.filter((c) => c !== "flock 9")).toEqual([]);
	});

	test("the volume not mounted: nothing is bound", () => {
		const f = fixture({ volumeMounted: false });
		const r = f.run("up");
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("is not mounted");
		expect(r.calls.filter((c) => c !== "flock 9")).toEqual([]);
	});

	test("a missing, unreadable or empty list fails and binds nothing (a loop over nothing is not success)", () => {
		const f = fixture();
		const none = f.run("up", {}, join(f.root, "no-such-list"));
		expect(none.status).not.toBe(0);
		expect(none.calls.filter((c) => c !== "flock 9")).toEqual([]);
		put(f.root, "empty.list", "# nothing\n\n");
		const empty = f.run("up", {}, join(f.root, "empty.list"));
		expect(empty.status).not.toBe(0);
		expect(empty.stderr).toContain("no entries");
		expect(empty.calls.filter((c) => c !== "flock 9")).toEqual([]);
		const chk = f.run("check", {}, join(f.root, "empty.list"));
		expect(chk.status).not.toBe(0);
	});

	test("running it again binds nothing twice", () => {
		const f = fixture();
		expect(f.run("up").status).toBe(0);
		const second = f.run("up");
		expect(second.status, second.stderr).toBe(0);
		expect(
			second.calls.filter((c) => c.startsWith("mount --bind")),
		).toHaveLength(entries().length);
		expect(second.stdout).toContain("already bound");
	});

	test("swap goes on when the volume has a swapfile, and not otherwise", () => {
		const withSwap = fixture({ swapfile: true });
		expect(withSwap.run("up").calls).toContain(
			`swapon ${withSwap.root}/srv/neo-state/swapfile`,
		);
		const without = fixture();
		expect(without.run("up").calls.some((c) => c.startsWith("swapon"))).toBe(
			false,
		);
	});

	test("the share mount units of the volume are copied to /run/systemd/system and systemd reloads", () => {
		const f = fixture({ shareUnits: true });
		const r = f.run("up");
		expect(r.status, r.stderr).toBe(0);
		expect(
			existsSync(join(f.root, "run/systemd/system/mnt-neo-secretshare.mount")),
		).toBe(true);
		expect(
			existsSync(
				join(f.root, "run/systemd/system/mnt-neo-secretshare.automount"),
			),
		).toBe(true);
		expect(r.calls).toContain("systemctl daemon-reload");
		// never onto the readable root
		expect(
			existsSync(join(f.root, "etc/systemd/system/mnt-neo-secretshare.mount")),
		).toBe(false);
	});

	test("the automounts are started after the reload, and nothing is enabled", () => {
		const f = fixture({ shareUnits: true });
		const r = f.run("up");
		const reload = r.calls.indexOf("systemctl daemon-reload");
		const start = r.calls.indexOf(
			"systemctl start --no-block -- mnt-neo-secretshare.automount",
		);
		expect(reload).toBeGreaterThanOrEqual(0);
		expect(start).toBeGreaterThan(reload);
		expect(r.calls.some((c) => c.includes("systemctl enable"))).toBe(false);
	});

	test("without share units both folders are made for the helper and no automount is started", () => {
		const f = fixture();
		const r = f.run("up");
		expect(r.status, r.stderr).toBe(0);
		expect(existsSync(join(f.root, "srv/neo-state/systemd"))).toBe(true);
		expect(existsSync(join(f.root, "run/systemd/system"))).toBe(true);
		expect(r.calls.some((c) => c.includes("--no-block"))).toBe(false);
	});
});

describe("binds.sh check", () => {
	test("passes only when every target is a mount point", () => {
		const f = fixture();
		expect(f.run("check").status).not.toBe(0);
		f.run("up");
		expect(f.run("check").status).toBe(0);
		// one target gone
		const mounts = readFileSync(join(f.state, "mounts"), "utf8")
			.split("\n")
			.filter((l) => l !== `${f.root}/var/log`)
			.join("\n");
		writeFileSync(join(f.state, "mounts"), mounts);
		const r = f.run("check");
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("/var/log is not a mount point");
	});
});

describe("binds.sh mount, unmount, down", () => {
	test("mount: e2fsck -p first, then mount with noatime,discard", () => {
		const f = fixture({ volumeMounted: false });
		const r = f.run("mount");
		expect(r.status, r.stderr).toBe(0);
		expect(r.calls).toEqual([
			`e2fsck -p ${f.root}/dev/mapper/neo-state`,
			`mount -o noatime,discard ${f.root}/dev/mapper/neo-state ${f.root}/srv/neo-state`,
		]);
	});

	test("mount: errors that e2fsck corrected (exit 1) are fine, a failed repair stops before the mount", () => {
		const ok = fixture({ volumeMounted: false });
		writeFileSync(join(ok.state, "e2fsck-rc"), "1");
		const reboot = fixture({ volumeMounted: false });
		// 2 = corrected, "reboot needed" applies to a mounted root only (review I2)
		writeFileSync(join(reboot.state, "e2fsck-rc"), "2");
		expect(reboot.run("mount").status).toBe(0);
		expect(ok.run("mount").status).toBe(0);
		const bad = fixture({ volumeMounted: false });
		writeFileSync(join(bad.state, "e2fsck-rc"), "4");
		const r = bad.run("mount");
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("e2fsck -p");
		expect(r.calls.some((c) => c.startsWith("mount "))).toBe(false);
	});

	test("mount: the volume not open is an error, an already mounted volume is left alone", () => {
		const f = fixture({ volumeMounted: false });
		rmSync(join(f.root, "dev/mapper/neo-state"));
		expect(f.run("mount").status).not.toBe(0);
		const again = fixture();
		const r = again.run("mount");
		expect(r.status).toBe(0);
		expect(r.calls).toEqual([]);
	});

	test("down unmounts the binds last to first and swaps off; unmount leaves the volume for the end", () => {
		const f = fixture({ swapfile: true });
		f.run("up");
		writeFileSync(join(f.state, "calls"), "");
		const r = f.run("down");
		expect(r.status, r.stderr).toBe(0);
		// journald lets go of /var/log right before it is unmounted (review m3)
		const targets = entries()
			.map(([, t]) => t)
			.reverse()
			.flatMap((t) =>
				t === "/var/log"
					? ["journalctl --relinquish-var", `umount ${f.root}${t}`]
					: [`umount ${f.root}${t}`],
			);
		expect(r.calls).toEqual([
			`swapoff ${f.root}/srv/neo-state/swapfile`,
			...targets,
		]);
		expect(r.mounts).toEqual([`${f.root}/srv/neo-state`]);
		writeFileSync(join(f.state, "calls"), "");
		const u = f.run("unmount");
		expect(u.status).toBe(0);
		expect(u.calls).toEqual([`umount ${f.root}/srv/neo-state`]);
	});
});

describe("seeding a new source: atomic, locked, synced (review m1, m2)", () => {
	test("the copy is made next to the source, flushed, and moved into place; nothing of it is left", () => {
		const f = fixture({ skipSource: "/var/lib/libvirt" });
		put(f.root, "var/lib/libvirt/images.xml", "<root content>");
		const r = f.run("up");
		expect(r.status, r.stderr).toBe(0);
		const src = `${f.root}/srv/neo-state/binds/var/lib/libvirt`;
		expect(r.calls).toContain(`sync -f ${src}.neo-new`);
		expect(existsSync(`${src}.neo-new`)).toBe(false);
		expect(readFileSync(join(src, "images.xml"), "utf8")).toBe(
			"<root content>",
		);
	});

	test("what an interrupted seed left (a partial .neo-new, no source) is replaced, not merged or bound", () => {
		const f = fixture({ skipSource: "/var/lib/libvirt" });
		put(f.root, "var/lib/libvirt/images.xml", "<root content>");
		put(f.root, "srv/neo-state/binds/var/lib/libvirt.neo-new/half", "partial");
		const r = f.run("up");
		expect(r.status, r.stderr).toBe(0);
		const src = join(f.root, "srv/neo-state/binds/var/lib/libvirt");
		expect(existsSync(join(src, "half"))).toBe(false);
		expect(existsSync(join(src, "images.xml"))).toBe(true);
		expect(existsSync(`${src}.neo-new`)).toBe(false);
	});

	test("a file source is made the same way", () => {
		const f = fixture({ skipSource: "/etc/neo/neo.env" });
		put(f.root, "etc/neo/neo.env", "NEO_PORT=8081\n");
		const r = f.run("up");
		expect(r.status, r.stderr).toBe(0);
		const src = `${f.root}/srv/neo-state/binds/etc/neo/neo.env`;
		expect(r.calls).toContain(`sync -f ${src}.neo-new`);
		expect(existsSync(`${src}.neo-new`)).toBe(false);
	});

	test("up holds the lock of the volume before it touches anything, so the installer's up and the unit's cannot overlap", () => {
		const f = fixture();
		const r = f.run("up");
		expect(r.status, r.stderr).toBe(0);
		const lock = r.calls.findIndex((c) => c.startsWith("flock "));
		expect(lock).toBeGreaterThanOrEqual(0);
		expect(lock).toBeLessThan(
			r.calls.findIndex((c) => c.startsWith("mount --bind")),
		);
		expect(existsSync(join(f.root, "srv/neo-state/binds.lock"))).toBe(true);
	});

	test("a record that cannot be read counts as lost, not as not recorded", () => {
		if (process.getuid?.() === 0) return; // root reads a mode 000 file
		const f = fixture({ skipSource: "/var/lib/libvirt" });
		const record = join(f.root, "srv/neo-state/binds.created");
		chmodSync(record, 0o000);
		try {
			const r = f.run("up");
			expect(r.status).not.toBe(0);
			expect(r.stderr).toContain("missing source /var/lib/libvirt");
			expect(r.calls.some((c) => c.startsWith("mount --bind"))).toBe(false);
		} finally {
			chmodSync(record, 0o600);
		}
	});

	test("the record is flushed after a run that appended to it, and not after one that did not", () => {
		const f = fixture({ skipSource: "/var/lib/libvirt" });
		const record = `${f.root}/srv/neo-state/binds.created`;
		const first = f.run("up");
		expect(first.calls).toContain(`sync -f ${record}`);
		writeFileSync(join(f.state, "calls"), "");
		const second = f.run("up");
		expect(second.calls).not.toContain(`sync -f ${record}`);
	});
});

describe("the root's copy of a new source is emptied below the bind (review N4)", () => {
	const seeded = () => {
		const f = fixture({ skipSource: "/var/lib/libvirt" });
		put(f.root, "var/lib/libvirt/images.xml", "<root content>");
		put(f.root, "var/lib/libvirt/qemu/vm.log", "the log of a VM");
		return f;
	};

	test("up never deletes the root's copy (it runs at every boot); it only notes what it verified", () => {
		const f = seeded();
		const r = f.run("up");
		expect(r.status, r.stderr).toBe(0);
		expect(existsSync(join(f.root, "var/lib/libvirt/images.xml"))).toBe(true);
	});

	test("scrub empties the verified copy below the bind, keeps the volume's, trims the root, and says what it did", () => {
		const f = seeded();
		expect(f.run("up").status).toBe(0);
		const r = f.run("scrub");
		expect(r.status, r.stderr).toBe(0);
		expect(readdirSync(join(f.root, "var/lib/libvirt"))).toEqual([]);
		const src = join(f.root, "srv/neo-state/binds/var/lib/libvirt");
		expect(readFileSync(join(src, "images.xml"), "utf8")).toBe(
			"<root content>",
		);
		expect(readFileSync(join(src, "qemu/vm.log"), "utf8")).toBe(
			"the log of a VM",
		);
		expect(r.stdout).toContain("emptied the root's copy of /var/lib/libvirt");
		expect(r.calls.some((c) => c.startsWith("fstrim "))).toBe(true);
		// once: the list is spent
		writeFileSync(join(f.state, "calls"), "");
		const again = f.run("scrub");
		expect(again.status).toBe(0);
		expect(again.stdout).toContain("nothing to empty");
		expect(again.calls.some((c) => c.startsWith("fstrim "))).toBe(false);
	});

	test("a file target is truncated on the root and keeps the bytes in the volume", () => {
		const f = fixture({ skipSource: "/etc/neo/neo.env" });
		put(f.root, "etc/neo/neo.env", "NEO_SECRET=1\n");
		expect(f.run("up").status).toBe(0);
		expect(f.run("scrub").status).toBe(0);
		expect(readFileSync(join(f.root, "etc/neo/neo.env"), "utf8")).toBe("");
		expect(
			readFileSync(join(f.root, "srv/neo-state/binds/etc/neo/neo.env"), "utf8"),
		).toBe("NEO_SECRET=1\n");
	});

	test("a source that was already there was not seeded: scrub has nothing to do and touches nothing", () => {
		const f = fixture();
		put(f.root, "var/lib/neo/leftover", "not ours to delete");
		expect(f.run("up").status).toBe(0);
		const r = f.run("scrub");
		expect(r.status, r.stderr).toBe(0);
		expect(existsSync(join(f.root, "var/lib/neo/leftover"))).toBe(true);
	});

	test("a target that is not bound is left alone", () => {
		const f = seeded();
		expect(f.run("up").status).toBe(0);
		// the bind went away (a failed unmount, a reboot between up and scrub): the content is then the live one
		const mounts = readFileSync(join(f.state, "mounts"), "utf8")
			.split("\n")
			.filter((l) => l !== `${f.root}/var/lib/libvirt`)
			.join("\n");
		writeFileSync(join(f.state, "mounts"), mounts);
		const r = f.run("scrub");
		expect(r.status, r.stderr).toBe(0);
		expect(existsSync(join(f.root, "var/lib/libvirt/images.xml"))).toBe(true);
		expect(r.stdout).toContain("is not bound");
	});

	// review 3, p1: a seed is noted for scrub only once its target is bound; a source made from the root whose bind did not happen is
	// taken back, so a later run copies the root again instead of binding a stale copy over what the services wrote since.
	const SEEDED = (f: { root: string }) => join(f.root, "run/neo-state-seeded");
	const seededLines = (f: { root: string }) =>
		existsSync(SEEDED(f)) ? readFileSync(SEEDED(f), "utf8") : "";
	const record = (f: { root: string }) =>
		readFileSync(join(f.root, "srv/neo-state/binds.created"), "utf8")
			.split("\n")
			.filter(Boolean);

	test("a bind that fails before the seeded target is bound: the new source and its record line are taken back, nothing is noted for scrub (review 3, p1)", () => {
		const f = seeded();
		writeFileSync(join(f.state, "mount-fails"), `${f.root}/var/lib/docker`);
		const r = f.run("up");
		expect(r.status).not.toBe(0);
		expect(seededLines(f)).toBe("");
		expect(
			existsSync(join(f.root, "srv/neo-state/binds/var/lib/libvirt")),
		).toBe(false);
		expect(record(f)).not.toContain("/var/lib/libvirt");
		expect(r.stdout).toContain("took back the source");
		// the root's copy is the live one and stays
		expect(
			readFileSync(join(f.root, "var/lib/libvirt/images.xml"), "utf8"),
		).toBe("<root content>");
		// the services wrote on: the next good run copies the newer root content, it does not bind an old copy
		writeFileSync(join(f.root, "var/lib/libvirt/images.xml"), "<newer>");
		rmSync(join(f.state, "mount-fails"));
		const again = f.run("up");
		expect(again.status, again.stderr).toBe(0);
		expect(
			readFileSync(
				join(f.root, "srv/neo-state/binds/var/lib/libvirt/images.xml"),
				"utf8",
			),
		).toBe("<newer>");
		expect(seededLines(f)).toBe("dir /var/lib/libvirt\n");
	});

	test("an up that succeeds keeps the source it made even when mountpoint misreads the target afterwards (review 4, m2)", () => {
		const f = seeded();
		writeFileSync(
			join(f.state, "mountpoint-lies"),
			`${f.root}/var/lib/libvirt\n`,
		);
		const r = f.run("up");
		expect(r.status, r.stderr).toBe(0);
		expect(r.stdout).not.toContain("took back");
		expect(
			existsSync(
				join(f.root, "srv/neo-state/binds/var/lib/libvirt/images.xml"),
			),
		).toBe(true);
		expect(record(f)).toContain("/var/lib/libvirt");
		// it is noted for scrub as bound: the bind did happen (the mount stand-in made it)
		expect(seededLines(f)).toBe("dir /var/lib/libvirt\n");
	});

	test("a bind that fails after the seeded target was bound keeps it and notes it: the volume holds the live copy (review 3, p1)", () => {
		const f = seeded();
		writeFileSync(join(f.state, "mount-fails"), `${f.root}/var/log`);
		const r = f.run("up");
		expect(r.status).not.toBe(0);
		expect(seededLines(f)).toBe("dir /var/lib/libvirt\n");
		expect(record(f)).toContain("/var/lib/libvirt");
		expect(
			existsSync(
				join(f.root, "srv/neo-state/binds/var/lib/libvirt/images.xml"),
			),
		).toBe(true);
	});

	test("up drops a note for scrub whose target is not bound when it starts (review 3, p1)", () => {
		const f = fixture();
		put(f.root, "var/lib/neo/leftover", "not ours to delete");
		put(f.root, "run/neo-state-seeded", "dir /var/lib/neo\n");
		expect(f.run("up").status).toBe(0);
		expect(seededLines(f)).toBe("");
		expect(f.run("scrub").stdout).toContain("nothing to empty");
		expect(existsSync(join(f.root, "var/lib/neo/leftover"))).toBe(true);
	});

	// review 3, p2: scrub never follows a symbolic link and never works outside the root's own copy of the target.
	test("a file target that is a symbolic link on the root is not followed: the volume's bytes stay (review 3, p2)", () => {
		const f = fixture({ skipSource: "/etc/neo/neo.env" });
		put(f.root, "etc/neo/neo.env", "NEO_SECRET=1\n");
		expect(f.run("up").status).toBe(0);
		const src = join(f.root, "srv/neo-state/binds/etc/neo/neo.env");
		rmSync(join(f.root, "etc/neo/neo.env"));
		symlinkSync(src, join(f.root, "etc/neo/neo.env"));
		const r = f.run("scrub");
		expect(r.status, r.stderr).toBe(0);
		expect(readFileSync(src, "utf8")).toBe("NEO_SECRET=1\n");
		expect(r.stdout).toContain("symbolic link");
	});

	test("a folder target that is a symbolic link, or lies below one, is left as it is (review 3, p2)", () => {
		const link = seeded();
		expect(link.run("up").status).toBe(0);
		const src = join(link.root, "srv/neo-state/binds/var/lib/libvirt");
		rmSync(join(link.root, "var/lib/libvirt"), { recursive: true });
		symlinkSync(src, join(link.root, "var/lib/libvirt"));
		const r = link.run("scrub");
		expect(r.status, r.stderr).toBe(0);
		expect(existsSync(join(src, "images.xml"))).toBe(true);
		expect(r.stdout).toContain("symbolic link");

		const parent = seeded();
		expect(parent.run("up").status).toBe(0);
		// /var/lib is a link to a folder somewhere else (another file system, the volume, ...)
		const elsewhere = join(parent.state, "elsewhere");
		renameSync(join(parent.root, "var/lib"), elsewhere);
		symlinkSync(elsewhere, join(parent.root, "var/lib"));
		const p = parent.run("scrub");
		expect(p.status, p.stderr).toBe(0);
		expect(existsSync(join(elsewhere, "libvirt/images.xml"))).toBe(true);
		expect(p.stdout).toContain("symbolic link");
	});

	// review 3, p4: the writable view of the root is released on every way out, and scrub holds the lock that `up` holds.
	test("scrub holds the volume's lock, and a scrub that fails still releases the view of the root (review 3, p4)", () => {
		if (process.getuid?.() === 0) return; // root deletes in a read-only folder
		const f = seeded();
		expect(f.run("up").status).toBe(0);
		writeFileSync(join(f.state, "calls"), "");
		const stuck = join(f.root, "var/lib/libvirt/qemu");
		chmodSync(stuck, 0o555);
		try {
			const r = f.run("scrub");
			expect(r.status, `${r.stdout}${r.stderr}`).not.toBe(0);
			expect(r.stderr).toContain("could not empty");
			expect(r.stdout).toContain("released the view of the root file system");
			expect(r.calls[0]?.startsWith("flock ")).toBe(true);
		} finally {
			chmodSync(stuck, 0o755);
		}
	});
});

describe("binds.sh, review m3 and m9", () => {
	test("down lets journald go of /var/log before it unmounts it", () => {
		const f = fixture();
		f.run("up");
		writeFileSync(join(f.state, "calls"), "");
		const r = f.run("down");
		expect(r.status, r.stderr).toBe(0);
		const relinquish = r.calls.indexOf("journalctl --relinquish-var");
		expect(relinquish).toBeGreaterThanOrEqual(0);
		expect(relinquish).toBeLessThan(
			r.calls.indexOf(`umount ${f.root}/var/log`),
		);
	});

	test("mount writes the note 'checking the file system' while e2fsck runs and removes it after, also when e2fsck fails", () => {
		const note = (f: { root: string }) =>
			join(f.root, "run/neo-unlock/checking");
		const ok = fixture({ volumeMounted: false });
		expect(ok.run("mount").status).toBe(0);
		expect(readFileSync(join(ok.state, "checking-seen"), "utf8")).toMatch(
			/^checking [0-9]+\n$/,
		);
		expect(existsSync(note(ok))).toBe(false);
		const bad = fixture({ volumeMounted: false });
		writeFileSync(join(bad.state, "e2fsck-rc"), "4");
		expect(bad.run("mount").status).not.toBe(0);
		expect(existsSync(join(bad.state, "checking-seen"))).toBe(true);
		expect(existsSync(note(bad))).toBe(false);
	});
});

test("an unknown command is refused", () => {
	const f = fixture();
	const r = f.run("rm-rf");
	expect(r.status).not.toBe(0);
	expect(r.stderr).toContain("usage");
});

describe("shellcheck", () => {
	test("binds.sh and the stand-ins are clean", () => {
		const v = spawnSync("shellcheck", ["--version"], { encoding: "utf8" });
		if (v.status !== 0) return;
		const out = spawnSync("shellcheck", [BINDS], { encoding: "utf8" });
		expect(out.stdout + out.stderr).toBe("");
		expect(out.status).toBe(0);
	});
});

describe("binds.list", () => {
	test("holds the App Store's data folder, next to the stacks folder", () => {
		const lib = readFileSync(join(INSTALL, "lib.sh"), "utf8");
		const data = /^NEO_DATA_DIR=(\S+)$/m.exec(lib)?.[1] as string;
		expect(data).toBe("/srv/data");
		expect(entries()).toContainEqual(["dir", data]);
	});
});
