import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
	type FakeProcess,
	HOST_MOUNTS,
	mountLine,
	NAS,
	plantProcess,
} from "../../../../tests/support/share-files-proc.js";

// `proc.files` runs as root with CAP_SYS_PTRACE and works on a share that may be on a sleeping or hung NAS. This test is
// what keeps it to the files of the design (section 6) and away from the share: nothing under the mount root and no
// target of a link is ever opened, listed, looked at or resolved.
//
// The same hand on the file reads lets the tests end a process and give its number to another in the middle of a look.
const touched: string[] = [];
let before: (path: string) => void = () => {};
vi.mock("node:fs/promises", async (importOriginal) => {
	const real = await importOriginal<typeof import("node:fs/promises")>();
	const wrapped: Record<string, unknown> = { ...real };
	for (const [key, value] of Object.entries(real)) {
		if (typeof value !== "function") continue;
		wrapped[key] = (...args: unknown[]) => {
			if (typeof args[0] === "string") {
				touched.push(args[0]);
				before(args[0]);
			}
			return (value as (...a: unknown[]) => unknown)(...args);
		};
	}
	return { ...wrapped, default: wrapped };
});

const { createShareFilesModule, defaultShareFilesDeps } = await import(
	"./share-files.js"
);

let procRoot: string;
beforeEach(() => {
	procRoot = mkdtempSync(join(tmpdir(), "neo-helper-share-access-"));
});
afterEach(() => {
	before = () => {};
	rmSync(procRoot, { recursive: true, force: true });
});

const op = () =>
	createShareFilesModule({ ...defaultShareFilesDeps(), procRoot }).ops[
		"proc.files"
	];

test("a number used again during the look does not get the files of the process before it", async () => {
	plantProcess(procRoot, { pid: 1 });
	plantProcess(procRoot, {
		pid: 7,
		start: 1000,
		fds: { 3: "/mnt/neo/photos/a" },
	});
	before = (path) => {
		if (path !== join(procRoot, "7", "fd", "3")) return;
		before = () => {};
		writeFileSync(
			join(procRoot, "7", "stat"),
			`7 (other) S ${"0 ".repeat(18)}2000 ${"0 ".repeat(30)}\n`,
		);
	};
	expect((await op()({ shares: ["photos"] })).holders).toEqual([]);
});

test("a number used again between its namespace and its mount table: the next process of the namespace is asked", async () => {
	const ns = "mnt:[4026532001]";
	const mounts = [mountLine(863, "0:41", "/data", "nfs", `${NAS}/photos`)];
	plantProcess(procRoot, { pid: 1 });
	plantProcess(procRoot, { pid: 30, ns, mounts });
	plantProcess(procRoot, {
		pid: 31,
		ns,
		mounts,
		fds: { 3: { link: "/data/f", mnt: 863 } },
	});
	before = (path) => {
		if (path !== join(procRoot, "30", "mountinfo")) return;
		before = () => {};
		// number 30 is now a process of another namespace, without the share
		rmSync(join(procRoot, "30", "ns", "mnt"));
		symlinkSync("mnt:[4026532999]", join(procRoot, "30", "ns", "mnt"));
		writeFileSync(path, `${mountLine(1, "0:90", "/", "overlay", "x")}\n`);
	};
	expect(
		(await op()({ shares: ["photos"] })).holders.map((h) => h.pid),
	).toEqual([31]);
});

test("proc.files reads mount tables, ns/mnt, fd links, cwd, the fdinfo of share links and the stat of holders", async () => {
	const container = [
		mountLine(800, "0:90", "/", "overlay", "overlay"),
		mountLine(863, "0:41", "/data", "nfs", `${NAS}/photos`),
	];
	const processes: FakeProcess[] = [
		{ pid: 1, comm: "systemd" },
		{
			pid: 7,
			fds: { 3: "/mnt/neo/photos/a", 4: "/etc/shadow" },
			cwd: "/mnt/neo/photos",
		},
		{
			pid: 30,
			ns: "mnt:[4026532001]",
			mounts: container,
			fds: { 5: { link: "/data/f", mnt: 863 } },
		},
		{
			pid: 40,
			ns: "mnt:[4026532002]",
			mounts: [mountLine(900, "0:91", "/", "overlay", "overlay")],
			fds: { 3: "/mnt/neo/photos/a" },
		},
	];
	for (const p of processes) plantProcess(procRoot, p);
	for (const pid of ["7", "30", "40"]) {
		for (const secret of ["mem", "environ", "maps", "io", "cmdline", "cgroup"])
			writeFileSync(join(procRoot, pid, secret), "SECRET");
		symlinkSync("/mnt/neo/photos/a", join(procRoot, pid, "exe"));
	}
	touched.length = 0;

	const files = createShareFilesModule({
		...defaultShareFilesDeps(),
		procRoot,
	}).ops["proc.files"];
	const out = await files({ shares: ["photos"] });

	expect(out.holders.map((h) => h.pid)).toEqual([7, 30]);
	expect(HOST_MOUNTS.join()).toContain("/mnt/neo/photos");
	const outside = touched.filter((path) => !path.startsWith(procRoot));
	expect(outside).toEqual([]);
	const read = [...new Set(touched.map((p) => p.slice(procRoot.length + 1)))];
	expect(read.sort()).toEqual(
		[
			"",
			"1/ns/mnt",
			"1/mountinfo",
			"1/fd",
			"1/cwd",
			// of every process it looks into, so that a number used again is noticed
			"1/stat",
			"7/ns/mnt",
			"7/fd",
			"7/fd/3",
			"7/fd/4",
			"7/fdinfo/3",
			"7/cwd",
			"7/stat",
			"30/ns/mnt",
			"30/mountinfo",
			"30/fd",
			"30/fd/5",
			"30/fdinfo/5",
			"30/cwd",
			"30/stat",
			// its namespace has no mount of a share: nothing of the process itself is read
			"40/ns/mnt",
			"40/mountinfo",
		].sort(),
	);
});
