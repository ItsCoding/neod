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
	CONTAINER_CGROUP,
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

test("findHolders opens only cwd, root, fd/*, comm and, of a holder, ns/mnt of a process", async () => {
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
			"1/ns/mnt",
			"7/comm",
			"7/cwd",
			"7/fd",
			"7/fd/3",
			"7/fd/4",
			"7/ns/mnt",
			"7/root",
		].sort(),
	);
});

const POINT = "/mnt/neo/nas";
const rootMount = () => mountLine(20, "8:2", "/", "ext4", "/dev/sda2");
/** A container with one mount of the share's file system, from `source`, at `at`. */
const containerMounts = (id: number, at: string, source: string) => [
	mountLine(id - 1, "0:90", "/", "overlay", "overlay"),
	mountLine(id, "0:41", at, "nfs", source),
];

test("a holder through the share's own mount comes before those through another, whatever their numbers", async () => {
	plantProcess(proc, {
		pid: 1,
		mounts: [rootMount(), mountLine(31, "0:41", POINT, "nfs", `${NAS}/nas`)],
	});
	for (const pid of [30, 31])
		plantProcess(proc, {
			pid,
			comm: "db",
			ns: "mnt:[4026532001]",
			cgroup: CONTAINER_CGROUP,
			mounts: containerMounts(863, "/data", `${NAS}/nas`),
			fds: { 3: { link: "/data/f", mnt: 863 } },
		});
	// the one that keeps the share from being unmounted, with the highest number
	plantProcess(proc, {
		pid: 90000,
		comm: "rsync",
		mounts: [rootMount(), mountLine(31, "0:41", POINT, "nfs", `${NAS}/nas`)],
		fds: { 3: `${POINT}/a` },
	});
	expect((await findHolders(proc, POINT)).map((h) => h.pid)).toEqual([
		90000, 30, 31,
	]);
});

test("another share of the same file system on the NAS has the same device: its holders are not named", async () => {
	const host = [
		rootMount(),
		mountLine(31, "0:41", POINT, "nfs", `${NAS}/nas`),
		mountLine(32, "0:41", "/mnt/neo/media", "nfs", `${NAS}/media`),
	];
	plantProcess(proc, { pid: 1, mounts: host });
	plantProcess(proc, {
		pid: 7,
		comm: "player",
		mounts: host,
		fds: { 3: { link: "/mnt/neo/media/film.mkv", mnt: 32 } },
	});
	const bind = (pid: number, source: string) =>
		plantProcess(proc, {
			pid,
			comm: `c${pid}`,
			ns: `mnt:[402653${pid}]`,
			cgroup: CONTAINER_CGROUP,
			mounts: containerMounts(800 + pid, "/data", source),
			fds: { 3: { link: "/data/f", mnt: 800 + pid } },
		});
	bind(30, `${NAS}/media`);
	// a folder of the share, and one whose name only starts like the share's
	bind(31, `${NAS}/nas/sub`);
	bind(32, `${NAS}/nas-old`);
	bind(33, `${NAS}/nas/`);
	// the parent of the share is not the share
	bind(34, NAS);
	expect((await findHolders(proc, POINT)).map((h) => h.pid)).toEqual([31, 33]);
});

test("containers that use the share at its own path do not push the host's holder off the names", async () => {
	const host = [rootMount(), mountLine(31, "0:41", POINT, "nfs", `${NAS}/nas`)];
	plantProcess(proc, { pid: 1, mounts: host });
	// their links read like the host's, but their binds are private: they do not keep the share from being unmounted
	for (const pid of [30, 31])
		plantProcess(proc, {
			pid,
			ns: "mnt:[4026532001]",
			cgroup: CONTAINER_CGROUP,
			mounts: containerMounts(863, POINT, `${NAS}/nas`),
			fds: { 3: { link: `${POINT}/f`, mnt: 863 } },
		});
	plantProcess(proc, {
		pid: 90000,
		mounts: host,
		fds: { 3: `${POINT}/a` },
	});
	expect((await findHolders(proc, POINT)).map((h) => h.pid)).toEqual([
		90000, 30, 31,
	]);
});

test("another share's open files do not use up the cap before a holder of this one is found", async () => {
	const host = [
		rootMount(),
		mountLine(31, "0:41", POINT, "nfs", `${NAS}/nas`),
		mountLine(32, "0:41", "/mnt/neo/media", "nfs", `${NAS}/media`),
	];
	plantProcess(proc, { pid: 1, mounts: host });
	plantProcess(proc, {
		pid: 7,
		mounts: host,
		fds: {
			3: { link: "/mnt/neo/media/a.mkv", mnt: 32 },
			4: { link: "/mnt/neo/media/b.mkv", mnt: 32 },
		},
	});
	plantProcess(proc, {
		pid: 30,
		ns: "mnt:[4026532001]",
		cgroup: CONTAINER_CGROUP,
		mounts: containerMounts(863, "/data", `${NAS}/nas`),
		fds: { 3: { link: "/data/f", mnt: 863 } },
	});
	expect(
		(await findHolders(proc, POINT, { maxHeld: 1 })).map((h) => h.pid),
	).toEqual([30]);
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
		cgroup: CONTAINER_CGROUP,
		mounts: inside(863, "/media"),
		fds: { 3: { link: "/media/film.mkv", mnt: 863 } },
	});
	plantProcess(proc, {
		pid: 40,
		comm: "sh",
		ns: "mnt:[4026532002]",
		cgroup: CONTAINER_CGROUP,
		mounts: inside(901, "/data"),
		cwd: "/data/sub",
	});
	// the same path, on the container's own disk
	plantProcess(proc, {
		pid: 50,
		comm: "other",
		ns: "mnt:[4026532003]",
		cgroup: CONTAINER_CGROUP,
		mounts: [mountLine(950, "0:91", "/", "overlay", "overlay")],
		fds: { 3: { link: "/media/film.mkv", mnt: 950 } },
	});
	touched.length = 0;
	expect(await findHolders(proc, point)).toEqual([
		{ pid: 30, comm: "jellyfin", through: "container" },
		{ pid: 40, comm: "sh", through: "container" },
	]);
	expect(touched.filter((path) => !path.startsWith(proc))).toEqual([]);
	for (const name of names())
		expect(name).toMatch(
			/^$|^\d+\/(cwd|root|comm|cgroup|mountinfo|ns\/mnt|fd|fd\/\d+|fdinfo\/\d+)$/,
		);
});

// systemd gives a service with `PrivateTmp` or `ProtectSystem` a mount namespace of its own, and libvirt a machine: their
// copy of the share's mount follows the host's and does keep it from being unmounted
test("a mount namespace of its own makes no container: the control group says which is one", async () => {
	const host = [rootMount(), mountLine(31, "0:41", POINT, "nfs", `${NAS}/nas`)];
	plantProcess(proc, { pid: 1, comm: "systemd", mounts: host });
	const own = (pid: number, comm: string, cgroup: string) =>
		plantProcess(proc, {
			pid,
			comm,
			cgroup,
			ns: `mnt:[402653${pid}]`,
			mounts: [mountLine(700 + pid, "0:41", POINT, "nfs", `${NAS}/nas`)],
			fds: { 3: { link: `${POINT}/film.mkv`, mnt: 700 + pid } },
		});
	own(30, "jellyfin", CONTAINER_CGROUP);
	own(40, "smbd", "0::/system.slice/smbd.service\n");
	own(
		50,
		"qemu",
		"0::/machine.slice/machine-qemu\\x2d1\\x2dweb.scope/libvirt/emulator\n",
	);
	// a host that is itself in a container (the dev target) has the outer one's name in front of its units
	own(60, "node", `0::/docker/${"a".repeat(64)}/system.slice/neo.service\n`);
	expect(await findHolders(proc, POINT)).toEqual([
		{ pid: 40, comm: "smbd" },
		{ pid: 50, comm: "qemu" },
		{ pid: 60, comm: "node" },
		{ pid: 30, comm: "jellyfin", through: "container" },
	]);
});

test("a service that has the share through another folder is not called a container", async () => {
	plantProcess(proc, {
		pid: 1,
		mounts: [rootMount(), mountLine(31, "0:41", POINT, "nfs", `${NAS}/nas`)],
	});
	plantProcess(proc, {
		pid: 40,
		comm: "syncd",
		cgroup: "0::/system.slice/syncd.service\n",
		ns: "mnt:[4026532040]",
		mounts: [mountLine(901, "0:41", "/data", "nfs", `${NAS}/nas`)],
		fds: { 3: { link: "/data/f", mnt: 901 } },
	});
	expect(await findHolders(proc, POINT)).toEqual([
		{ pid: 40, comm: "syncd", through: "bind" },
	]);
});
