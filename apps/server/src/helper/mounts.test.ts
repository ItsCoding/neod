import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type MountName, NeoError, type NfsMountSpec } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	CONTAINER_CGROUP,
	mountLine,
	plantProcess,
} from "../../../../tests/support/share-files-proc.js";
import type { MountProbe, RunChild } from "./limits.js";
import {
	createMountModule,
	findHolders,
	MOUNT_UNIT_NAMES,
	type MountDeps,
	mountOptions,
	parseMountUnit,
	renderAutomountUnit,
	renderMountUnit,
} from "./mounts.js";
import { createOps, defaultOpsDeps, registerOps, runOp } from "./ops.js";
import { UNIT_MARKER } from "./units.js";

const golden = join(dirname(fileURLToPath(import.meta.url)), "__golden__");
function expectGolden(file: string, actual: string) {
	const path = join(golden, file);
	if (process.env.NEO_UPDATE_GOLDEN === "1") {
		mkdirSync(golden, { recursive: true });
		writeFileSync(path, actual);
	}
	expect(actual).toBe(readFileSync(path, "utf8"));
}

const V3: NfsMountSpec = {
	name: "nas",
	server: "192.168.1.20",
	export: "/volume1/neo",
	version: "3",
	readOnly: false,
};
const V42RO: NfsMountSpec = {
	name: "media",
	server: "nas.lan",
	export: "/export/media",
	version: "4.2",
	readOnly: true,
};

describe("unit rendering", () => {
	test("golden: a v3 read-write share", () => {
		expectGolden("nas-v3.mount", renderMountUnit(V3));
		expectGolden("nas-v3.automount", renderAutomountUnit(V3));
	});

	test("golden: a v4.2 read-only share", () => {
		expectGolden("media-v42-ro.mount", renderMountUnit(V42RO));
		expectGolden("media-v42-ro.automount", renderAutomountUnit(V42RO));
	});

	test("v3 carries proto=tcp,nolock, v4.x does not, and the safety options are always there", () => {
		expect(mountOptions(V3)).toBe(
			"vers=3,rw,hard,timeo=150,retrans=3,noexec,nosuid,nodev,_netdev,nofail,x-systemd.mount-timeout=30s,proto=tcp,nolock",
		);
		for (const version of ["4.2", "4.1", "4"] as const) {
			const options = mountOptions({ ...V3, version });
			expect(options).toContain(`vers=${version},`);
			expect(options).not.toContain("nolock");
			expect(options).not.toContain("proto=");
		}
		for (const spec of [V3, V42RO]) {
			const options = mountOptions(spec).split(",");
			for (const must of ["hard", "noexec", "nosuid", "nodev", "_netdev"])
				expect(options).toContain(must);
			expect(options).not.toContain("suid");
			expect(options).not.toContain("exec");
			expect(options).not.toContain("soft");
		}
		expect(mountOptions(V42RO).split(",")[1]).toBe("ro");
	});

	test("the unit type follows the version and the timeouts are the fixed ones", () => {
		expect(renderMountUnit(V3)).toContain("\nType=nfs\n");
		expect(renderMountUnit(V42RO)).toContain("\nType=nfs4\n");
		expect(renderMountUnit(V3)).toContain("\nTimeoutSec=45\n");
		expect(renderAutomountUnit(V3)).toContain("\nTimeoutIdleSec=0\n");
		expect(renderAutomountUnit(V3)).toContain("\nWantedBy=remote-fs.target\n");
	});

	test("both units start with the neod marker", () => {
		expect(renderMountUnit(V3).startsWith(`${UNIT_MARKER}\n`)).toBe(true);
		expect(renderAutomountUnit(V3).startsWith(`${UNIT_MARKER}\n`)).toBe(true);
	});

	test.each([
		["a newline in the server", { server: "nas\nExecStart=/bin/sh" }],
		["an option smuggled in the server", { server: "a,rw,suid" }],
		["a newline in the export", { export: "/a\nExecStart=/bin/sh" }],
		["a comma in the export", { export: "/a,suid" }],
		["a name with a dash", { name: "my-nas" }],
		["a name with a path", { name: "../etc" }],
		["a bad version", { version: "4.0" as never }],
		["an unknown field", { options: "suid" } as never],
	])("%s never reaches a unit file", (_label, patch) => {
		const spec = { ...V3, ...patch } as NfsMountSpec;
		expect(() => renderMountUnit(spec)).toThrow();
		expect(() => renderAutomountUnit(spec)).toThrow();
	});

	test("a unit contains no user text beyond What and the name", () => {
		const text = renderMountUnit(V3);
		const withoutKnown = text
			.replaceAll(V3.server, "SERVER")
			.replaceAll(V3.export, "EXPORT")
			.replaceAll(V3.name, "NAME");
		expect(withoutKnown).not.toContain("192.168");
		expect(withoutKnown).not.toContain("volume1");
	});

	test("a unit parses back to its spec, and a hand-edited one does not", () => {
		for (const spec of [V3, V42RO])
			expect(
				parseMountUnit(spec.name as MountName, renderMountUnit(spec)),
			).toEqual(spec);
		const edited = renderMountUnit(V3).replace("noexec", "exec");
		expect(parseMountUnit("nas" as MountName, edited)).toBeNull();
		expect(
			parseMountUnit(
				"nas" as MountName,
				`${renderMountUnit(V3)}ExecStart=/x\n`,
			),
		).toBeNull();
		expect(parseMountUnit("nas" as MountName, "garbage")).toBeNull();
	});
});

// ---- operations on a temporary unit directory with a fake systemctl ----

let root: string;
let unitDir: string;
let mountRoot: string;
let calls: string[][];
let show: Record<string, string>;
/** The `ActiveState` of the automount unit. */
let automount: string;
let failing: (args: string[]) => boolean;
let probeCalls: string[];
let probeImpl: (path: string) => Promise<MountProbe>;
beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "neo-helper-mounts-")));
	unitDir = join(root, "units");
	mountRoot = join(root, "mnt");
	mkdirSync(unitDir);
	mkdirSync(mountRoot);
	calls = [];
	show = { LoadState: "loaded", ActiveState: "inactive", Result: "success" };
	automount = "inactive";
	failing = () => false;
	probeCalls = [];
	probeImpl = async () => ({
		type: "nfs",
		sizeBytes: 1000,
		freeBytes: 400,
	});
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const run: RunChild = async (call) => {
	const args = call.args.filter((a) => !a.startsWith("--no-"));
	calls.push(args);
	if (failing(args)) return { code: 1, stdout: "" };
	if (args[0] === "show")
		return {
			code: 0,
			stdout: Object.entries(
				args.at(-1)?.endsWith(".automount") ? { ActiveState: automount } : show,
			)
				.map(([k, v]) => `${k}=${v}`)
				.join("\n"),
		};
	return { code: 0, stdout: "" };
};

function make(over: Partial<MountDeps> = {}) {
	return createMountModule({
		unitDir,
		mountRoot,
		run,
		probe: async (path) => {
			probeCalls.push(path);
			return probeImpl(path);
		},
		probeDeadlineMs: 150,
		...over,
	}).ops;
}

const unit = (name: string) => join(unitDir, name);

describe("mount.write", () => {
	test("writes both units 0644, makes the mount point 0755 and enables the automount", async () => {
		await make()["mount.write"]({ spec: V3 });
		expect(readFileSync(unit("mnt-neo-nas.mount"), "utf8")).toBe(
			renderMountUnit(V3),
		);
		expect(readFileSync(unit("mnt-neo-nas.automount"), "utf8")).toBe(
			renderAutomountUnit(V3),
		);
		expect(statSync(unit("mnt-neo-nas.mount")).mode & 0o777).toBe(0o644);
		expect(statSync(join(mountRoot, "nas")).mode & 0o777).toBe(0o755);
		expect(calls.at(-1)).toEqual([
			"enable",
			"--now",
			"--quiet",
			"--",
			"mnt-neo-nas.automount",
		]);
		expect(calls.filter((c) => c[0] === "daemon-reload")).toHaveLength(2);
	});

	test("a unit not written by the helper is not overwritten and nothing is enabled", async () => {
		writeFileSync(
			unit("mnt-neo-nas.automount"),
			"[Automount]\nWhere=/mnt/neo/nas\n",
		);
		await expect(make()["mount.write"]({ spec: V3 })).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(readFileSync(unit("mnt-neo-nas.automount"), "utf8")).toBe(
			"[Automount]\nWhere=/mnt/neo/nas\n",
		);
		expect(calls.some((c) => c[0] === "enable")).toBe(false);
	});

	test("a mount point that is a symlink or a file is refused", async () => {
		symlinkSync(root, join(mountRoot, "nas"));
		await expect(make()["mount.write"]({ spec: V3 })).rejects.toMatchObject({
			code: "CONFLICT",
		});
		rmSync(join(mountRoot, "nas"));
		writeFileSync(join(mountRoot, "nas"), "x");
		await expect(make()["mount.write"]({ spec: V3 })).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(readdirSync(unitDir)).toEqual([]);
	});

	test("a missing /mnt/neo is UNAVAILABLE with a hint, and no unit is written", async () => {
		rmSync(mountRoot, { recursive: true });
		await expect(make()["mount.write"]({ spec: V3 })).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: expect.stringContaining("installer"),
		});
		expect(readdirSync(unitDir)).toEqual([]);
	});

	test("a second write of the same share replaces its units", async () => {
		const ops = make();
		await ops["mount.write"]({ spec: V3 });
		await ops["mount.write"]({ spec: { ...V3, readOnly: true } });
		expect(readFileSync(unit("mnt-neo-nas.mount"), "utf8")).toContain(
			"vers=3,ro,",
		);
	});
});

describe("mount.start, stop, remove", () => {
	test("start of a share that was never written is NOT_FOUND", async () => {
		await expect(make()["mount.start"]({ name: "nas" })).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		expect(calls).toEqual([]);
	});

	test("start runs the automount first (the autofs layer under the mount) and then the mount unit; a refusal of the mount is UNAVAILABLE with a hint", async () => {
		const ops = make();
		await ops["mount.write"]({ spec: V3 });
		calls.length = 0;
		await ops["mount.start"]({ name: "nas" });
		expect(calls).toEqual([
			["start", "--", "mnt-neo-nas.automount"],
			["start", "--", "mnt-neo-nas.mount"],
		]);
		failing = (a) => a[0] === "start";
		await expect(ops["mount.start"]({ name: "nas" })).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: expect.stringContaining("did not mount"),
		});
	});

	test("start still mounts when the automount cannot start (the point is a mount point already)", async () => {
		const ops = make();
		await ops["mount.write"]({ spec: V3 });
		calls.length = 0;
		failing = (a) => a[0] === "start" && a[2] === "mnt-neo-nas.automount";
		await expect(ops["mount.start"]({ name: "nas" })).resolves.toEqual({
			ok: true,
		});
		expect(calls.at(-1)).toEqual(["start", "--", "mnt-neo-nas.mount"]);
	});

	test("stop unmounts first and only then stops the automount (stopping the automount detaches the mount point lazily)", async () => {
		const ops = make();
		await ops["mount.write"]({ spec: V3 });
		calls.length = 0;
		await ops["mount.stop"]({ name: "nas" });
		expect(calls).toEqual([
			["stop", "--", "mnt-neo-nas.mount"],
			["stop", "--", "mnt-neo-nas.automount"],
		]);
	});

	test("a busy share is CONFLICT and its automount is never stopped", async () => {
		const ops = make();
		await ops["mount.write"]({ spec: V3 });
		calls.length = 0;
		failing = (a) => a[0] === "stop";
		await expect(ops["mount.stop"]({ name: "nas" })).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(calls).toEqual([["stop", "--", "mnt-neo-nas.mount"]]);
	});

	test("a busy share names the holders found under the proc root (cwd, root, fd), at most five, and survives unreadable pids", async () => {
		const proc = join(root, "proc");
		const point = join(mountRoot, "nas");
		const fake = (pid: number, comm: string, links: Record<string, string>) => {
			mkdirSync(join(proc, String(pid), "fd"), { recursive: true });
			writeFileSync(join(proc, String(pid), "comm"), `${comm}\n`);
			for (const [slot, target] of Object.entries(links))
				symlinkSync(target, join(proc, String(pid), slot));
		};
		fake(11, "bash", { cwd: point });
		fake(12, "tail", { cwd: "/", "fd/3": join(point, "sub", "log") });
		fake(13, "elsewhere", { cwd: `${point}x` });
		fake(14, "nolinks", {});
		mkdirSync(join(proc, "self"));
		for (const pid of [21, 22, 23, 24, 25])
			fake(pid, `p${pid}`, { root: point });
		const ops = make({ procRoot: proc });
		await ops["mount.write"]({ spec: V3 });
		failing = (a) => a[0] === "stop";
		await expect(ops["mount.stop"]({ name: "nas" })).rejects.toMatchObject({
			code: "CONFLICT",
			message:
				"The share is busy: bash (pid 11), tail (pid 12), p21 (pid 21), p22 (pid 22), p23 (pid 23) and 2 more",
		});
		const none = make({ procRoot: join(root, "no-such-proc") });
		await expect(none["mount.stop"]({ name: "nas" })).rejects.toMatchObject({
			code: "CONFLICT",
			message: "The share is busy or could not be unmounted",
		});
	});

	describe("findHolders", () => {
		const point = "/mnt/neo/nas";
		const fake = (
			proc: string,
			pid: number,
			comm: string,
			links: Record<string, string>,
		) => {
			mkdirSync(join(proc, String(pid), "fd"), { recursive: true });
			writeFileSync(join(proc, String(pid), "comm"), comm);
			for (const [slot, target] of Object.entries(links))
				symlinkSync(target, join(proc, String(pid), slot));
		};

		test("the name of a holder is cleaned: no control or direction characters, at most 40 characters, a fallback when empty", async () => {
			const proc = join(root, "proc");
			fake(proc, 1, "ok\n\u001b[31m‮gnirts\nsafe to force", { cwd: point });
			fake(proc, 2, "x".repeat(100), { cwd: point });
			fake(proc, 3, "\n", { cwd: point });
			const holders = await findHolders(proc, point);
			const byPid = Object.fromEntries(holders.map((h) => [h.pid, h.comm]));
			expect(
				[...(byPid[1] ?? "")].some((c) => {
					const code = c.charCodeAt(0);
					return (
						code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x202e
					);
				}),
			).toBe(false);
			expect(byPid[1]).toContain("ok");
			expect(byPid[2]).toHaveLength(40);
			expect(byPid[3]).toBe("unknown");
		});

		test("at most maxFds descriptors are read per process", async () => {
			const proc = join(root, "proc");
			fake(proc, 1, "late", { "fd/0": "/dev/null", "fd/1": "/dev/null" });
			symlinkSync(join(point, "f"), join(proc, "1", "fd", "2"));
			expect(await findHolders(proc, point, { maxFds: 3 })).toHaveLength(1);
			expect(await findHolders(proc, point, { maxFds: 2 })).toHaveLength(0);
		});

		test("the refusal of a busy share names a container that holds it through a bind", async () => {
			const proc = join(root, "proc");
			const ops = make({ procRoot: proc });
			await ops["mount.write"]({ spec: V3 });
			const share = `${V3.server}:${V3.export}`;
			plantProcess(proc, {
				pid: 1,
				comm: "systemd",
				mounts: [mountLine(31, "0:41", join(mountRoot, "nas"), "nfs", share)],
			});
			plantProcess(proc, {
				pid: 30,
				comm: "jellyfin",
				ns: "mnt:[4026532001]",
				cgroup: CONTAINER_CGROUP,
				mounts: [mountLine(863, "0:41", "/media", "nfs", share)],
				fds: { 3: { link: "/media/film.mkv", mnt: 863 } },
			});
			failing = (a) => a[0] === "stop";
			await expect(ops["mount.stop"]({ name: "nas" })).rejects.toMatchObject({
				code: "CONFLICT",
				message:
					"The share could not be unmounted. Programs in containers also use it: jellyfin (pid 30)",
			});
		});

		test("a container that has the share at the host's own path is not said to block it", async () => {
			const proc = join(root, "proc");
			const ops = make({ procRoot: proc });
			await ops["mount.write"]({ spec: V3 });
			const share = `${V3.server}:${V3.export}`;
			const point = join(mountRoot, "nas");
			plantProcess(proc, {
				pid: 1,
				comm: "systemd",
				mounts: [mountLine(31, "0:41", point, "nfs", share)],
			});
			plantProcess(proc, {
				pid: 30,
				comm: "node",
				ns: "mnt:[4026532001]",
				cgroup: CONTAINER_CGROUP,
				mounts: [mountLine(863, "0:41", point, "nfs", share)],
				fds: { 3: { link: join(point, "a"), mnt: 863 } },
			});
			failing = (a) => a[0] === "stop";
			await expect(ops["mount.stop"]({ name: "nas" })).rejects.toMatchObject({
				code: "CONFLICT",
				message:
					"The share could not be unmounted. Programs in containers also use it: node (pid 30)",
			});
		});

		test("a service with a mount namespace of its own keeps the share busy, and is named as the cause", async () => {
			const proc = join(root, "proc");
			const ops = make({ procRoot: proc });
			await ops["mount.write"]({ spec: V3 });
			const share = `${V3.server}:${V3.export}`;
			const point = join(mountRoot, "nas");
			plantProcess(proc, {
				pid: 1,
				comm: "systemd",
				mounts: [mountLine(31, "0:41", point, "nfs", share)],
			});
			plantProcess(proc, {
				pid: 30,
				comm: "node",
				cgroup:
					"0::/system.slice/system-neo\\x2dfiles.slice/neo-files-roots@1.service\n",
				ns: "mnt:[4026532001]",
				mounts: [mountLine(863, "0:41", point, "nfs", share)],
				fds: { 3: { link: join(point, "a"), mnt: 863 } },
			});
			failing = (a) => a[0] === "stop";
			await expect(ops["mount.stop"]({ name: "nas" })).rejects.toMatchObject({
				code: "CONFLICT",
				message: "The share is busy: node (pid 30)",
			});
		});

		test("a program of the host that has it through another folder is not called a container", async () => {
			const proc = join(root, "proc");
			const ops = make({ procRoot: proc });
			await ops["mount.write"]({ spec: V3 });
			const share = `${V3.server}:${V3.export}`;
			const host = [
				mountLine(31, "0:41", join(mountRoot, "nas"), "nfs", share),
				mountLine(32, "0:41", "/var/lib/notes", "nfs", `${share}/neo-notes`),
			];
			plantProcess(proc, { pid: 1, comm: "systemd", mounts: host });
			plantProcess(proc, {
				pid: 30,
				comm: "neod",
				mounts: host,
				fds: { 3: { link: "/var/lib/notes/a.md", mnt: 32 } },
			});
			failing = (a) => a[0] === "stop";
			await expect(ops["mount.stop"]({ name: "nas" })).rejects.toMatchObject({
				code: "CONFLICT",
				message:
					"The share could not be unmounted. Programs also use it through another folder: neod (pid 30)",
			});
		});

		test("the program that blocks the unmount is named, however many containers hold the share too", async () => {
			const proc = join(root, "proc");
			const ops = make({ procRoot: proc });
			await ops["mount.write"]({ spec: V3 });
			const share = `${V3.server}:${V3.export}`;
			const host = [
				mountLine(31, "0:41", join(mountRoot, "nas"), "nfs", share),
			];
			plantProcess(proc, { pid: 1, comm: "systemd", mounts: host });
			for (const pid of [30, 31, 32, 33, 34, 35])
				plantProcess(proc, {
					pid,
					comm: "db",
					ns: "mnt:[4026532001]",
					cgroup: CONTAINER_CGROUP,
					mounts: [mountLine(863, "0:41", "/data", "nfs", share)],
					fds: { 3: { link: "/data/f", mnt: 863 } },
				});
			plantProcess(proc, {
				pid: 90000,
				comm: "rsync",
				mounts: host,
				fds: { 3: join(mountRoot, "nas", "a") },
			});
			failing = (a) => a[0] === "stop";
			await expect(ops["mount.stop"]({ name: "nas" })).rejects.toMatchObject({
				code: "CONFLICT",
				message:
					"The share is busy: rsync (pid 90000), db (pid 30), db (pid 31), db (pid 32), db (pid 33) and 2 more",
			});
		});

		test("a scan past its deadline reports what it has instead of running on", async () => {
			const proc = join(root, "proc");
			fake(proc, 1, "bash", { cwd: point });
			expect(await findHolders(proc, point, { deadlineMs: 0 })).toEqual([]);
			const ops = make({ procRoot: proc, holderLimits: { deadlineMs: 0 } });
			await ops["mount.write"]({ spec: V3 });
			failing = (a) => a[0] === "stop";
			await expect(ops["mount.stop"]({ name: "nas" })).rejects.toMatchObject({
				code: "CONFLICT",
				message: "The share is busy or could not be unmounted",
			});
		});
	});

	test("a forced stop stops the automount before the mount unit", async () => {
		const ops = make();
		await ops["mount.write"]({ spec: V3 });
		calls.length = 0;
		await ops["mount.stop"]({ name: "nas", force: true });
		expect(calls).toEqual([
			["stop", "--", "mnt-neo-nas.automount"],
			["stop", "--", "mnt-neo-nas.mount"],
		]);
	});

	test("a forced stop that still fails is UNAVAILABLE (never CONFLICT, so no one is offered force again)", async () => {
		const ops = make();
		await ops["mount.write"]({ spec: V3 });
		calls.length = 0;
		failing = (a) => a[0] === "stop" && a[2] === "mnt-neo-nas.mount";
		await expect(
			ops["mount.stop"]({ name: "nas", force: true }),
		).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: expect.stringContaining("could not be detached"),
		});
		failing = (a) => a[0] === "stop" && a[2] === "mnt-neo-nas.automount";
		await expect(
			ops["mount.stop"]({ name: "nas", force: true }),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});

	test("remove stops, disables and deletes both units and the empty mount point", async () => {
		const ops = make();
		await ops["mount.write"]({ spec: V3 });
		calls.length = 0;
		await ops["mount.remove"]({ name: "nas" });
		expect(readdirSync(unitDir)).toEqual([]);
		expect(existsSync(join(mountRoot, "nas"))).toBe(false);
		expect(calls.slice(0, 3)).toEqual([
			["stop", "--", "mnt-neo-nas.mount"],
			["stop", "--", "mnt-neo-nas.automount"],
			["disable", "--now", "--quiet", "--", "mnt-neo-nas.automount"],
		]);
	});

	test("remove of a busy share keeps the units", async () => {
		const ops = make();
		await ops["mount.write"]({ spec: V3 });
		failing = (a) => a[0] === "stop";
		await expect(ops["mount.remove"]({ name: "nas" })).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(readdirSync(unitDir).sort()).toEqual([
			"mnt-neo-nas.automount",
			"mnt-neo-nas.mount",
		]);
	});

	test("remove leaves a mount point that holds files, and units that are not ours", async () => {
		const ops = make();
		mkdirSync(join(mountRoot, "nas"));
		writeFileSync(join(mountRoot, "nas", "precious"), "x");
		writeFileSync(unit("mnt-neo-nas.mount"), "[Mount]\nWhat=mine:/x\n");
		await expect(ops["mount.remove"]({ name: "nas" })).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(calls).toEqual([]);
		expect(existsSync(unit("mnt-neo-nas.mount"))).toBe(true);
		expect(existsSync(join(mountRoot, "nas", "precious"))).toBe(true);
		rmSync(unit("mnt-neo-nas.mount"));
		await ops["mount.remove"]({ name: "nas" });
		expect(existsSync(join(mountRoot, "nas", "precious"))).toBe(true);
	});

	test("remove of a share that is not there is fine", async () => {
		await expect(make()["mount.remove"]({ name: "nas" })).resolves.toEqual({
			ok: true,
		});
		expect(calls).toEqual([]);
	});
});

describe("mount.status", () => {
	const written = async (over: Partial<MountDeps> = {}) => {
		const ops = make(over);
		await ops["mount.write"]({ spec: V3 });
		calls.length = 0;
		return ops;
	};

	test("a unit that is gone is missing", async () => {
		expect(await make()["mount.status"]({ name: "nas" })).toMatchObject({
			name: "nas",
			state: "missing",
		});
		expect(calls).toEqual([]);
	});

	test("an active mount that answers is mounted with its sizes and since", async () => {
		const ops = await written();
		show = {
			LoadState: "loaded",
			ActiveState: "active",
			ActiveEnterTimestamp: "@1793000000",
		};
		expect(await ops["mount.status"]({ name: "nas" })).toEqual({
			name: "nas",
			state: "mounted",
			since: 1793000000000,
			message: null,
			freeBytes: 400,
			sizeBytes: 1000,
		});
		expect(probeCalls).toEqual([join(mountRoot, "nas")]);
	});

	test("an inactive mount is unmounted and the mount point is not touched", async () => {
		const ops = await written();
		show = {
			LoadState: "loaded",
			ActiveState: "inactive",
			InactiveEnterTimestamp: "@1793000100",
		};
		expect(await ops["mount.status"]({ name: "nas" })).toMatchObject({
			state: "unmounted",
			since: 1793000100000,
		});
		expect(probeCalls).toEqual([]);
	});

	test("an idle share whose automount waits mounts on first use; a disconnected one does not", async () => {
		const ops = await written();
		automount = "active";
		expect(await ops["mount.status"]({ name: "nas" })).toMatchObject({
			state: "unmounted",
			onDemand: true,
		});
		// the mount point under the automount is never touched: that would mount it
		expect(probeCalls).toEqual([]);
		automount = "inactive";
		expect(await ops["mount.status"]({ name: "nas" })).not.toHaveProperty(
			"onDemand",
		);
	});

	test("a share that is autofs only and waits mounts on first use", async () => {
		const ops = await written();
		show = { LoadState: "loaded", ActiveState: "active" };
		automount = "active";
		probeImpl = async () => ({ type: "autofs", sizeBytes: 0, freeBytes: 0 });
		expect(await ops["mount.status"]({ name: "nas" })).toMatchObject({
			state: "unmounted",
			onDemand: true,
		});
	});

	test("a failed unit is failed with its result", async () => {
		const ops = await written();
		show = { LoadState: "loaded", ActiveState: "failed", Result: "exit-code" };
		expect(await ops["mount.status"]({ name: "nas" })).toMatchObject({
			state: "failed",
			message: expect.stringContaining("exit-code"),
		});
	});

	test("a share that is autofs only is unmounted", async () => {
		const ops = await written();
		show = { LoadState: "loaded", ActiveState: "active" };
		probeImpl = async () => ({ type: "autofs", sizeBytes: 0, freeBytes: 0 });
		expect(await ops["mount.status"]({ name: "nas" })).toMatchObject({
			state: "unmounted",
		});
	});

	test("stat timeout reports stalled, and the answer comes within the deadline even if the probe never returns", async () => {
		const ops = await written();
		show = { LoadState: "loaded", ActiveState: "active" };
		probeImpl = () => new Promise(() => {});
		const started = Date.now();
		expect(await ops["mount.status"]({ name: "nas" })).toMatchObject({
			state: "stalled",
		});
		expect(Date.now() - started).toBeLessThan(2000);
	});

	test("a probe the child runner killed (UNAVAILABLE) is stalled too", async () => {
		const ops = await written();
		show = { LoadState: "loaded", ActiveState: "active" };
		probeImpl = async () => {
			throw new NeoError("UNAVAILABLE", "The mount did not answer in time");
		};
		expect(await ops["mount.status"]({ name: "nas" })).toMatchObject({
			state: "stalled",
		});
	});

	test("while a probe is still stuck no second one is started", async () => {
		const ops = await written();
		show = { LoadState: "loaded", ActiveState: "active" };
		probeImpl = () => new Promise(() => {});
		await ops["mount.status"]({ name: "nas" });
		const second = await ops["mount.status"]({ name: "nas" });
		expect(second.state).toBe("stalled");
		expect(probeCalls).toHaveLength(1);
	});

	test("calls that overlap on a healthy share share one probe and all see it mounted", async () => {
		const ops = await written();
		show = { LoadState: "loaded", ActiveState: "active" };
		probeImpl = async () => {
			await new Promise((r) => setTimeout(r, 40));
			return { type: "nfs4", sizeBytes: 100, freeBytes: 50 };
		};
		const answers = await Promise.all([
			ops["mount.status"]({ name: "nas" }),
			ops["mount.status"]({ name: "nas" }),
			ops["mount.status"]({ name: "nas" }),
		]);
		expect(answers.map((a) => a.state)).toEqual([
			"mounted",
			"mounted",
			"mounted",
		]);
		expect(probeCalls).toHaveLength(1);
		// the probe is done: the next call asks again, not the old answer
		await ops["mount.status"]({ name: "nas" });
		expect(probeCalls).toHaveLength(2);
	});

	test("a call that overlaps a probe that never returns is stalled when the probe's deadline passes, no later", async () => {
		const ops = await written();
		show = { LoadState: "loaded", ActiveState: "active" };
		probeImpl = () => new Promise(() => {});
		const started = Date.now();
		const answers = await Promise.all([
			ops["mount.status"]({ name: "nas" }),
			ops["mount.status"]({ name: "nas" }),
		]);
		expect(answers.map((a) => a.state)).toEqual(["stalled", "stalled"]);
		expect(Date.now() - started).toBeLessThan(1000);
		expect(probeCalls).toHaveLength(1);
	});

	test("a deactivating (hung unmount) unit is stalled without a probe", async () => {
		const ops = await written();
		show = { LoadState: "loaded", ActiveState: "deactivating" };
		expect(await ops["mount.status"]({ name: "nas" })).toMatchObject({
			state: "stalled",
		});
		expect(probeCalls).toEqual([]);
	});

	test("an unreadable share is failed", async () => {
		const ops = await written();
		show = { LoadState: "loaded", ActiveState: "active" };
		probeImpl = async () => {
			throw new NeoError("NOT_FOUND", "Nothing there to read");
		};
		expect(await ops["mount.status"]({ name: "nas" })).toMatchObject({
			state: "failed",
		});
	});
});

describe("mount.list", () => {
	test("lists what the helper wrote, parsed back, and skips foreign and edited units", async () => {
		const ops = make();
		await ops["mount.write"]({ spec: V3 });
		await ops["mount.write"]({ spec: V42RO });
		writeFileSync(unit("mnt-neo-foreign.mount"), "[Mount]\nWhat=x:/y\n");
		writeFileSync(
			unit("mnt-neo-edited.mount"),
			`${renderMountUnit({ ...V3, name: "edited" })}ExecStart=/x\n`,
		);
		writeFileSync(unit("other.mount"), "x");
		const list = await ops["mount.list"]({});
		expect(list.map((s) => s.name).sort()).toEqual(["media", "nas"]);
		expect(list.find((s) => s.name === "media")).toEqual(V42RO);
	});

	test("an empty directory lists nothing", async () => {
		expect(await make()["mount.list"]({})).toEqual([]);
	});
});

describe("registration", () => {
	test("the mount units are the only unit names of the module, all anchored", () => {
		for (const pattern of MOUNT_UNIT_NAMES) {
			expect(pattern.source.startsWith("^")).toBe(true);
			expect(pattern.source.endsWith("$")).toBe(true);
		}
		expect(MOUNT_UNIT_NAMES.some((p) => p.test("mnt-neo-nas.mount"))).toBe(
			true,
		);
		expect(MOUNT_UNIT_NAMES.some((p) => p.test("neo-helper.service"))).toBe(
			false,
		);
	});

	test("createOps answers every operation of the allow-list, mounts included", () => {
		const ops = createOps({
			...defaultOpsDeps(() => "1"),
			mounts: { unitDir, mountRoot, run },
		});
		for (const op of [
			"mount.write",
			"mount.remove",
			"mount.start",
			"mount.stop",
			"mount.status",
			"mount.list",
		] as const)
			expect(typeof ops[op]).toBe("function");
	});

	test("an operation registered twice, unknown or with an unanchored unit pattern is a bug", () => {
		const mounts = make();
		const target = { ...mounts };
		expect(() =>
			registerOps(target, { ops: mounts, unitNames: MOUNT_UNIT_NAMES }),
		).toThrow(/twice/);
		expect(() =>
			registerOps(
				{},
				{ ops: { "x.y": async () => ({}) } as never, unitNames: [] },
			),
		).toThrow(/not in HELPER_OPS/);
		expect(() => registerOps({}, { ops: {}, unitNames: [/mnt/] })).toThrow(
			/anchored/,
		);
	});

	test.each([
		["server with a comma", { server: "a,suid" }],
		["server with a space", { server: "a b" }],
		["export with ..", { export: "/a/../b" }],
		["name with a path", { name: "../x" }],
		["version 2", { version: "2" }],
		["an extra option", { options: "suid" }],
	])(
		"runOp refuses mount.write with %s as INVALID and writes nothing",
		async (_l, patch) => {
			const ops = createOps({
				...defaultOpsDeps(() => "1"),
				mounts: { unitDir, mountRoot, run },
			});
			await expect(
				runOp(ops, "mount.write", { spec: { ...V3, ...patch } }),
			).rejects.toMatchObject({ code: "INVALID" });
			expect(readdirSync(unitDir)).toEqual([]);
			expect(calls).toEqual([]);
		},
	);

	test("the mount point is created owner-only writable even under a 0077 umask", async () => {
		const before = process.umask(0o077);
		try {
			await make()["mount.write"]({ spec: V3 });
		} finally {
			process.umask(before);
		}
		expect(statSync(join(mountRoot, "nas")).mode & 0o777).toBe(0o755);
		chmodSync(join(mountRoot, "nas"), 0o755);
	});
});
