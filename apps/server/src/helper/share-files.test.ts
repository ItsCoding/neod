import { constants, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	HELPER_MAX_RESPONSE_BYTES,
	HELPER_OPS,
	type ProcFilesResult,
} from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	type FakeProcess,
	HOST_MOUNTS,
	mountLine,
	NAS,
	plantProcess,
} from "../../../../tests/support/share-files-proc.js";
import { LIMITS } from "./limits.js";
import { createHelperServer } from "./protocol.js";
import {
	createShareFilesModule,
	defaultShareFilesDeps,
	isDeletedName,
	parseFdinfo,
	type ShareFilesDeps,
	shareDevices,
	splitAtMount,
} from "./share-files.js";

let procRoot: string;
beforeEach(() => {
	procRoot = mkdtempSync(join(tmpdir(), "neo-helper-share-files-"));
});
afterEach(() => rmSync(procRoot, { recursive: true, force: true }));

/** The flags of the machine the fixtures speak of. */
const X86 = { directory: 0o200000, append: 0o2000, largefile: 0o100000 };
const ARM = { directory: 0o40000, append: 0o2000, largefile: 0o400000 };

function make(
	processes: FakeProcess[],
	over: Partial<ShareFilesDeps> = {},
	limits: Partial<ShareFilesDeps["limits"]> = {},
) {
	if (!processes.some((p) => p.pid === 1))
		plantProcess(procRoot, { pid: 1, comm: "systemd" });
	for (const p of processes) plantProcess(procRoot, p);
	const module = createShareFilesModule({
		...defaultShareFilesDeps(),
		procRoot,
		openFlags: X86,
		now: () => 1_700_000_000_000,
		monotonic: () => 0,
		limits: { ...LIMITS, ...limits },
		...over,
	});
	const files = (shares = ["photos"]) => module.ops["proc.files"]({ shares });
	return { module, files };
}

const onShare = "/mnt/neo/photos";
/** The holders without the pid 1 that every fixture has. */
const holderOf = (out: ProcFilesResult, pid: number) =>
	out.holders.find((h) => h.pid === pid);
const filesOf = (out: ProcFilesResult, pid: number) =>
	holderOf(out, pid)?.files ?? [];

describe("the pure helpers", () => {
	test("shareDevices takes the NFS mount at /mnt/neo/<name>, never the autofs under it", () => {
		const table = [
			...HOST_MOUNTS,
			mountLine(40, "0:50", "/mnt/neo/media", "autofs", "systemd-1"),
			mountLine(41, "0:51", "/mnt/neo/backups", "nfs4", `${NAS}/my backups`),
		].join("\n");
		expect(shareDevices(table, ["photos", "media", "backups", "none"])).toEqual(
			[
				{ name: "photos", device: "0:41", source: `${NAS}/photos` },
				{ name: "media", device: null, source: null },
				{ name: "backups", device: "0:51", source: `${NAS}/my backups` },
				{ name: "none", device: null, source: null },
			],
		);
	});

	test("a source that would have to be cut is left out: a cut one could name another folder", () => {
		const long = `${NAS}/${"a".repeat(400)}`;
		const table = mountLine(31, "0:41", "/mnt/neo/photos", "nfs", long);
		expect(shareDevices(table, ["photos"])).toEqual([
			{ name: "photos", device: "0:41", source: null },
		]);
	});

	test("splitAtMount takes the longest mount point, the later of two at one place", () => {
		const mount = (id: number, mountPoint: string) => ({
			id,
			root: "/",
			mountPoint,
			fstype: "nfs",
			source: "s",
			dev: "0:1",
		});
		const mounts = [
			mount(1, "/"),
			mount(2, "/data"),
			mount(3, "/data/in"),
			mount(4, "/data"),
		];
		expect(splitAtMount("/data/a/b", mounts)).toMatchObject({
			mount: { id: 4 },
			below: "/a/b",
		});
		expect(splitAtMount("/data", mounts)).toMatchObject({ below: "/" });
		expect(splitAtMount("/data/in/x", mounts)).toMatchObject({
			mount: { id: 3 },
			below: "/x",
		});
		expect(splitAtMount("/database", mounts)).toMatchObject({
			mount: { id: 1 },
			below: "/database",
		});
		expect(splitAtMount("socket:[5]", mounts)).toBeNull();
	});

	test("parseFdinfo reads the position, the octal flags and the mount id", () => {
		expect(
			parseFdinfo("pos:\t42\nflags:\t02444000\nmnt_id:\t511\nino:\t2313\n"),
		).toEqual({ pos: 42, flags: 0o2444000, mntId: 511 });
		expect(parseFdinfo("flags:\t0100000\nmnt_id:\t5\n")).toEqual({
			pos: null,
			flags: 0o100000,
			mntId: 5,
		});
		expect(parseFdinfo("pos:\t0\nmnt_id:\t5\n")).toBeNull();
		expect(parseFdinfo("pos:\t0\nflags:\t0\n")).toBeNull();
		expect(parseFdinfo("")).toBeNull();
	});

	test.each([
		["/mnt/neo/photos/.nfs0000abcd00000001", true],
		["/data/.nfs0000abcd", true],
		["/data/old (deleted)", true],
		["/data/.nfsrc", false],
		["/data/.nfs", false],
		["/data/.nfs0000abcd/file", false],
		["/data/(deleted) notes", false],
	])("isDeletedName(%s) is %s", (link, deleted) => {
		expect(isDeletedName(link)).toBe(deleted);
	});
});

describe("proc.files", () => {
	test("a host program's file on the share: mount point, path below it, position, access and source", async () => {
		const { files } = make([
			{
				pid: 7,
				start: 555,
				fds: {
					0: "/dev/null",
					3: {
						link: `${onShare}/2024/IMG_0412.HEIC`,
						pos: 4096,
						flags: X86.largefile,
					},
					4: "socket:[12]",
				},
			},
		]);
		const out = await files();
		expect(HELPER_OPS["proc.files"].result.parse(out)).toEqual(out);
		expect(out).toMatchObject({
			sampledAt: 1_700_000_000_000,
			truncated: false,
			shares: [{ name: "photos", device: "0:41", source: `${NAS}/photos` }],
		});
		expect(out.holders).toEqual([
			{
				pid: 7,
				startTime: 555,
				device: "0:41",
				more: 0,
				files: [
					{
						fd: 3,
						mountPoint: onShare,
						below: "/2024/IMG_0412.HEIC",
						kind: "file",
						access: "read",
						append: false,
						pos: 4096,
						deleted: false,
						source: `${NAS}/photos`,
					},
				],
			},
		]);
		expect(out.fdsRead).toBe(3);
	});

	test("a container's bind of a sub folder: its own mount point and the path below it, not a guessed share path", async () => {
		const { files } = make([
			{
				pid: 30,
				ns: "mnt:[4026532001]",
				mounts: [
					mountLine(800, "0:90", "/", "overlay", "overlay"),
					mountLine(863, "0:41", "/data", "nfs", `${NAS}/photos/p1-sub`),
				],
				fds: { 3: { link: "/data/f", mnt: 863 } },
				cwd: "/data",
			},
		]);
		expect(filesOf(await files(), 30)).toEqual([
			{
				fd: 3,
				mountPoint: "/data",
				below: "/f",
				kind: "file",
				access: "read",
				append: false,
				pos: 0,
				deleted: false,
				source: `${NAS}/photos/p1-sub`,
			},
			{
				fd: null,
				mountPoint: "/data",
				below: "/",
				kind: "cwd",
				access: null,
				append: false,
				pos: null,
				deleted: false,
				source: `${NAS}/photos/p1-sub`,
			},
		]);
	});

	test("the Notes bind of the host is a mount of the share like any other", async () => {
		const { files } = make([
			{
				pid: 9,
				ns: "mnt:[4026532002]",
				mounts: [
					...HOST_MOUNTS,
					mountLine(
						60,
						"0:41",
						"/var/lib/neonotesnas",
						"nfs",
						`${NAS}/photos/neo-notes`,
					),
				],
				fds: { 8: { link: "/var/lib/neonotesnas/a.md", mnt: 60, flags: 1 } },
			},
		]);
		expect(filesOf(await files(), 9)).toMatchObject([
			{
				mountPoint: "/var/lib/neonotesnas",
				below: "/a.md",
				access: "write",
				source: `${NAS}/photos/neo-notes`,
			},
		]);
	});

	test("a mount inside the share that is not the share: its files and folders are not on the share", async () => {
		const nested = `${onShare}/usb`;
		const { files } = make([
			{
				pid: 9,
				ns: "mnt:[4026532003]",
				mounts: [
					...HOST_MOUNTS,
					mountLine(70, "8:17", nested, "ext4", "/dev/sdb1"),
				],
				fds: { 3: { link: `${nested}/a`, mnt: 70 } },
				cwd: `${nested}/dir`,
			},
		]);
		expect((await files()).holders).toEqual([]);
	});

	test("two shares of one file system on the NAS have one device, and a file on it is told once", async () => {
		const table = [
			...HOST_MOUNTS,
			mountLine(32, "0:41", "/mnt/neo/media", "nfs", `${NAS}/media`),
		];
		const { files } = make([
			{ pid: 1, mounts: table },
			{ pid: 7, mounts: table, fds: { 3: `${onShare}/a` } },
		]);
		const out = await files(["photos", "media"]);
		expect(out.shares.map((s) => s.device)).toEqual(["0:41", "0:41"]);
		expect(out.holders.map((h) => [h.pid, h.files.length])).toEqual([[7, 1]]);
	});

	test("a process in a namespace without a mount of a share is not looked into", async () => {
		const { files } = make([
			{
				pid: 9,
				ns: "mnt:[4026532004]",
				mounts: [mountLine(90, "0:90", "/", "overlay", "overlay")],
				fds: { 3: { link: `${onShare}/a`, mnt: 31 } },
				cwd: onShare,
			},
		]);
		const out = await files();
		expect(out.holders).toEqual([]);
		expect(out.fdsRead).toBe(0);
	});

	// The kernel writes a link against the reader's root, so it is the full path inside the namespace, also for a process
	// that changed its root; its own mountinfo shows the mount points below that root only.
	const narrow = [mountLine(31, "0:41", "/data", "nfs", `${NAS}/photos`)];
	const jailed = { fds: { 3: "/srv/jail/data/f" }, cwd: "/srv/jail/data" };

	test("a chrooted process is found through the view of its namespace's first process", async () => {
		const { files } = make([
			{
				pid: 9,
				ns: "mnt:[4026532005]",
				mounts: [
					mountLine(31, "0:41", "/srv/jail/data", "nfs", `${NAS}/photos`),
				],
			},
			{ pid: 10, ns: "mnt:[4026532005]", mounts: narrow, ...jailed },
		]);
		expect(filesOf(await files(), 10)).toMatchObject([
			{ mountPoint: "/srv/jail/data", below: "/f", kind: "file" },
			{ mountPoint: "/srv/jail/data", below: "/", kind: "cwd" },
		]);
	});

	test("a namespace whose first process changed its root shows a narrow view: nothing matches, nothing is guessed", async () => {
		const { files } = make([
			{ pid: 9, ns: "mnt:[4026532005]", mounts: narrow, ...jailed },
		]);
		expect((await files()).holders).toEqual([]);
	});

	test("the open files kept in one call are bounded", async () => {
		const { files } = make(
			[
				{
					pid: 7,
					fds: Object.fromEntries(
						[3, 4, 5, 6, 7].map((fd) => [fd, `${onShare}/f${fd}`]),
					),
				},
			],
			{},
			{ shareFilesMaxHeld: 3 },
		);
		const out = await files();
		expect(out.truncated).toBe(true);
		expect(filesOf(out, 7)).toHaveLength(3);
		// the two that did not fit are still counted
		expect(holderOf(out, 7)?.more).toBe(2);
	});

	test("a deleted file is flagged and no path of it leaves: NFS renames it to .nfsXXXX, a folder gets (deleted)", async () => {
		const { files } = make([
			{
				pid: 7,
				fds: {
					3: `${onShare}/secret/.nfs000000000001a2b300000001`,
					4: {
						link: `${onShare}/secret/dir (deleted)`,
						flags: X86.directory,
					},
				},
				cwd: `${onShare}/secret/dir (deleted)`,
			},
		]);
		const out = await files();
		expect(filesOf(out, 7).map((f) => [f.deleted, f.below, f.kind])).toEqual([
			[true, "", "file"],
			[true, "", "folder"],
			[true, "", "cwd"],
		]);
		expect(JSON.stringify(out)).not.toMatch(/secret|\.nfs0/);
	});

	test.each([
		["x86_64", X86],
		["arm64", ARM],
	])(
		"a folder is told from a file by O_DIRECTORY of %s",
		async (_arch, flags) => {
			const { files } = make(
				[
					{
						pid: 7,
						fds: {
							3: {
								link: `${onShare}/dir`,
								flags: flags.directory | flags.largefile,
							},
							4: { link: `${onShare}/file`, flags: flags.largefile },
						},
					},
				],
				{ openFlags: flags },
			);
			expect(filesOf(await files(), 7).map((f) => [f.below, f.kind])).toEqual([
				["/file", "file"],
				["/dir", "folder"],
			]);
		},
	);

	test("the flags of the running machine are used, never a literal", () => {
		expect(defaultShareFilesDeps().openFlags).toEqual({
			directory: constants.O_DIRECTORY,
			append: constants.O_APPEND,
		});
	});

	test("access from the two low bits, and a file opened to append says so", async () => {
		const { files } = make([
			{
				pid: 7,
				fds: {
					3: { link: `${onShare}/r`, flags: 0 },
					4: { link: `${onShare}/w`, flags: 1 | X86.append },
					5: { link: `${onShare}/rw`, flags: 2 },
				},
			},
		]);
		expect(filesOf(await files(), 7).map((f) => [f.access, f.append])).toEqual([
			["read", false],
			["write", true],
			["readwrite", false],
		]);
	});

	test("files without a readable fdinfo, or of a mount that is not listed, are left out", async () => {
		const { files } = make([
			{
				pid: 7,
				fds: {
					3: { link: `${onShare}/gone`, info: null },
					4: { link: `${onShare}/junk`, info: "junk" },
					5: { link: `${onShare}/other`, mnt: 999 },
				},
			},
		]);
		expect((await files()).holders).toEqual([]);
	});

	test("at most 64 files of a process: regular files first, then folders, then the working folder, each by fd", async () => {
		const fds: FakeProcess["fds"] = {
			2: { link: `${onShare}/dir`, flags: X86.directory },
		};
		for (let fd = 3; fd < 73; fd++) fds[fd] = `${onShare}/f${fd}`;
		const { files } = make([{ pid: 7, fds, cwd: onShare }]);
		const holder = holderOf(await files(), 7);
		expect(holder?.files).toHaveLength(64);
		// 70 files, 1 folder, 1 working folder
		expect(holder?.more).toBe(8);
		expect(holder?.files.map((f) => f.fd)).toEqual(
			Array.from({ length: 64 }, (_, i) => i + 3),
		);
	});

	test("folders come before the working folder", async () => {
		const { files } = make([
			{
				pid: 7,
				fds: {
					3: { link: `${onShare}/dir`, flags: X86.directory },
					4: `${onShare}/file`,
				},
				cwd: onShare,
			},
		]);
		expect(filesOf(await files(), 7).map((f) => f.kind)).toEqual([
			"file",
			"folder",
			"cwd",
		]);
	});

	test("4,097 descriptors: 4,096 are read and the answer says it is not whole", async () => {
		const fds: FakeProcess["fds"] = {};
		for (let fd = 0; fd < 4096; fd++) fds[fd] = "/dev/null";
		fds[4096] = `${onShare}/past-the-limit`;
		const { files } = make([{ pid: 7, fds }]);
		const out = await files();
		expect(out.fdsRead).toBe(4096);
		expect(out.truncated).toBe(true);
		expect(out.holders).toEqual([]);
	});

	test("the links of one call are bounded", async () => {
		const { files } = make(
			[{ pid: 7, fds: { 3: "/dev/null", 4: `${onShare}/a` } }],
			{},
			{ shareFilesMaxReadlinks: 2 },
		);
		const out = await files();
		expect(out.truncated).toBe(true);
		expect(out.holders).toEqual([]);
	});

	test("past the deadline it answers with what it found and says so", async () => {
		let at = 0;
		const { files } = make(
			Array.from({ length: 8 }, (_, i) => ({
				pid: i + 2,
				fds: { 3: `${onShare}/f` },
			})),
			{ monotonic: () => (at += 100) },
			{ procConcurrency: 1 },
		);
		const out = await files();
		expect(out.truncated).toBe(true);
		expect(out.holders.length).toBeGreaterThan(0);
		expect(out.holders.length).toBeLessThan(8);
	});

	test("at most 200 holders, the lowest numbers", async () => {
		const { files } = make(
			[2, 3, 4].map((pid) => ({ pid, fds: { 3: `${onShare}/f` } })),
			{},
			{ shareFilesMaxHolders: 2 },
		);
		const out = await files();
		expect(out.holders.map((h) => h.pid)).toEqual([2, 3]);
		expect(out.truncated).toBe(true);
	});

	test("the answer stays under its byte budget: files are counted in `more`, not sent", async () => {
		const fds: FakeProcess["fds"] = {};
		for (let fd = 3; fd < 23; fd++)
			fds[fd] = `${onShare}/${"é".repeat(100)}${fd}`;
		const { files } = make(
			[{ pid: 7, fds }],
			{},
			{ shareFilesMaxAnswerBytes: 2000 },
		);
		const out = await files();
		const holder = holderOf(out, 7);
		expect(out.truncated).toBe(true);
		expect(holder?.files.length).toBeGreaterThan(0);
		expect((holder?.files.length ?? 0) + (holder?.more ?? 0)).toBe(20);
		expect(Buffer.byteLength(JSON.stringify(holder?.files))).toBeLessThan(2100);
		expect(LIMITS.shareFilesMaxAnswerBytes).toBeLessThan(
			HELPER_MAX_RESPONSE_BYTES * 0.75,
		);
	});

	test("paths and sources are cleaned; a long path keeps its end", async () => {
		const long = `${onShare}/${"a/".repeat(200)}the-end.jpg`;
		const bidi = String.fromCharCode(0x202e);
		const table = [
			mountLine(20, "8:2", "/", "ext4", "/dev/sda2"),
			mountLine(31, "0:41", onShare, "nfs", `${NAS}/my photos`),
		];
		const { files } = make([
			{ pid: 1, mounts: table },
			{
				pid: 7,
				mounts: table,
				fds: { 3: long, 4: `${onShare}/a\n${bidi}gpj.exe` },
			},
		]);
		const out = await files();
		expect(out.shares[0]?.source).toBe(`${NAS}/my photos`);
		const [first, second] = filesOf(out, 7);
		expect(first?.below.length).toBeLessThanOrEqual(300);
		expect(first?.below.startsWith("/…")).toBe(true);
		expect(first?.below.endsWith("/the-end.jpg")).toBe(true);
		expect(first?.source).toBe(`${NAS}/my photos`);
		expect(second?.below).toBe("/a gpj.exe");
	});

	test("a share that is only behind its automount has no device, and nothing is scanned", async () => {
		const table = [
			mountLine(20, "8:2", "/", "ext4", "/dev/sda2"),
			mountLine(30, "0:40", onShare, "autofs", "systemd-1"),
		];
		const { files } = make([
			{ pid: 1, mounts: table },
			{ pid: 7, mounts: table, fds: { 3: `${onShare}/a` }, cwd: onShare },
		]);
		const out = await files();
		expect(out.shares).toEqual([
			{ name: "photos", device: null, source: null },
		]);
		expect(out.holders).toEqual([]);
		expect(out.fdsRead).toBe(0);
		expect(out.truncated).toBe(false);
	});

	test("without the host's mount table nothing is known, and the answer says it is not whole", async () => {
		const { files } = make([]);
		rmSync(join(procRoot, "1", "mountinfo"));
		const out = await files();
		expect(out).toMatchObject({
			shares: [{ name: "photos", device: null, source: null }],
			holders: [],
			truncated: true,
		});
	});

	test("a process that ends during the look is left out, not an error", async () => {
		const { files } = make([{ pid: 7, fds: { 3: `${onShare}/a` } }]);
		rmSync(join(procRoot, "7", "stat"));
		mkdirSync(join(procRoot, "8"));
		expect((await files()).holders).toEqual([]);
	});

	test("the arguments: 1 to 20 share names, nothing that is a path", () => {
		const args = HELPER_OPS["proc.files"].args;
		const names = (n: number) => Array.from({ length: n }, (_, i) => `s${i}`);
		expect(args.safeParse({ shares: ["photos"] }).success).toBe(true);
		expect(args.safeParse({ shares: names(20) }).success).toBe(true);
		for (const bad of [
			{},
			{ shares: [] },
			{ shares: names(21) },
			{ shares: ["../etc"] },
			{ shares: ["/mnt/neo/photos"] },
			{ shares: ["a-b"] },
			{ shares: ["photos"], path: "/etc" },
		])
			expect(args.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
	});

	test("no journal line when it works, and never a name or a source in an answer or a line when it fails", async () => {
		const source = `${NAS}/private-source`;
		const table = [
			mountLine(20, "8:2", "/", "ext4", "/dev/sda2"),
			mountLine(31, "0:41", onShare, "nfs", source),
		];
		let broken = false;
		const { module } = make(
			[
				{ pid: 1, mounts: table },
				{ pid: 7, mounts: table, fds: { 3: `${onShare}/private-name` } },
			],
			{
				now: () => {
					if (broken) throw new Error(`boom ${source} private-name`);
					return 1;
				},
			},
		);
		const audit: string[] = [];
		const helper = createHelperServer({
			handlers: module.ops as never,
			audit: (line) => audit.push(line),
		});
		const socket = join(procRoot, "h.sock");
		await new Promise<void>((resolve) => helper.server.listen(socket, resolve));
		const ask = () =>
			new Promise<string>((resolve, reject) => {
				const client = createConnection(socket);
				let text = "";
				client.on("data", (chunk) => {
					text += String(chunk);
				});
				client.on("end", () => resolve(text));
				client.on("error", reject);
				client.write(
					`${JSON.stringify({ v: 1, id: "a", op: "proc.files", args: { shares: ["photos"] } })}\n`,
				);
			});
		try {
			expect(await ask()).toContain("private-name");
			expect(audit).toEqual([]);
			broken = true;
			const failed = await ask();
			expect(JSON.parse(failed)).toMatchObject({
				ok: false,
				error: {
					code: "INTERNAL",
					message: "The open files could not be read",
				},
			});
			expect(audit).toHaveLength(1);
			expect(`${failed}${audit.join()}`).not.toMatch(/private|boom/);
		} finally {
			helper.server.close();
		}
	});
});
