import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
	mountLine,
	NAS,
	plantProcess,
} from "../../../../tests/support/share-files-proc.js";

// The helper holds CAP_SYS_PTRACE so the holder scan can read the links of every process. The sandbox does not stop
// `/proc/<pid>/mem` (plain file I/O); these tests are what keeps the scan to cwd, root, fd/*, comm and, for a holder
// through another mount of the share, ns/mnt, mountinfo and fdinfo.
const touched: string[] = [];
vi.mock("node:fs/promises", async (importOriginal) => {
	const real = await importOriginal<typeof import("node:fs/promises")>();
	const wrapped: Record<string, unknown> = { ...real };
	for (const [key, value] of Object.entries(real)) {
		if (typeof value !== "function") continue;
		wrapped[key] = (...args: unknown[]) => {
			if (typeof args[0] === "string") touched.push(args[0]);
			return (value as (...a: unknown[]) => unknown)(...args);
		};
	}
	return { ...wrapped, default: wrapped };
});

const { findHolders } = await import("./mounts.js");

let proc: string;
beforeEach(() => {
	proc = mkdtempSync(join(tmpdir(), "neo-helper-holders-"));
	touched.length = 0;
});
afterEach(() => rmSync(proc, { recursive: true, force: true }));

/** What was touched below the fixture /proc, without repeats. */
const names = () =>
	[
		...new Set(
			touched
				.filter((path) => path.startsWith(proc))
				.map((path) => path.slice(proc.length + 1)),
		),
	].sort();

test("findHolders opens only cwd, root, fd/* and comm of a process", async () => {
	const point = "/mnt/neo/nas";
	const dir = join(proc, "7");
	mkdirSync(join(dir, "fd"), { recursive: true });
	for (const secret of ["mem", "environ", "maps", "stat", "status", "cmdline"])
		writeFileSync(join(dir, secret), "x");
	writeFileSync(join(dir, "comm"), "bash\n");
	symlinkSync("/", join(dir, "cwd"));
	symlinkSync("/", join(dir, "root"));
	symlinkSync("/dev/null", join(dir, "exe"));
	symlinkSync("/dev/null", join(dir, "fd", "3"));
	symlinkSync(`${point}/f`, join(dir, "fd", "4"));
	const found = await findHolders(proc, point);
	expect(found).toEqual([{ pid: 7, comm: "bash" }]);
	// 1/mountinfo says which device the share is; here there is none, so no other mount of it is looked for
	expect(names()).toEqual(
		[
			"",
			"1/mountinfo",
			"7/comm",
			"7/cwd",
			"7/fd",
			"7/fd/3",
			"7/fd/4",
			"7/root",
		].sort(),
	);
});

test("a container that holds the share through a bind is a holder, and nothing outside /proc is touched", async () => {
	const point = "/mnt/neo/nas";
	const root = mountLine(20, "8:2", "/", "ext4", "/dev/sda2");
	const inside = (id: number, at: string) => [
		mountLine(id - 1, "0:90", "/", "overlay", "overlay"),
		mountLine(id, "0:41", at, "nfs", `${NAS}/nas`),
	];
	plantProcess(proc, {
		pid: 1,
		comm: "systemd",
		mounts: [root, mountLine(31, "0:41", point, "nfs", `${NAS}/nas`)],
	});
	// its link names the file as the container sees it, which is no path of the host
	plantProcess(proc, {
		pid: 30,
		comm: "jellyfin",
		ns: "mnt:[4026532001]",
		mounts: inside(863, "/media"),
		fds: { 3: { link: "/media/film.mkv", mnt: 863 } },
	});
	plantProcess(proc, {
		pid: 40,
		comm: "sh",
		ns: "mnt:[4026532002]",
		mounts: inside(901, "/data"),
		cwd: "/data/sub",
	});
	// the same path, on the container's own disk
	plantProcess(proc, {
		pid: 50,
		comm: "other",
		ns: "mnt:[4026532003]",
		mounts: [mountLine(950, "0:91", "/", "overlay", "overlay")],
		fds: { 3: { link: "/media/film.mkv", mnt: 950 } },
	});
	touched.length = 0;
	expect(await findHolders(proc, point)).toEqual([
		{ pid: 30, comm: "jellyfin" },
		{ pid: 40, comm: "sh" },
	]);
	expect(touched.filter((path) => !path.startsWith(proc))).toEqual([]);
	for (const name of names())
		expect(name).toMatch(
			/^$|^\d+\/(cwd|root|comm|mountinfo|ns\/mnt|fd|fd\/\d+|fdinfo\/\d+)$/,
		);
});
