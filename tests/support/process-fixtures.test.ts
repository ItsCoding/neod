// The fixture programs of the real-host process proofs, run here without a dev target: the line protocol, and the walk of
// read-all.mjs over a made-up /proc tree (design 3.3 steps 1 to 3). So that a mistake in a fixture is found before a CI run.
import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startProgram } from "./process-programs.js";

const fixtures = fileURLToPath(
	new URL("../integration-real/fixtures/process-sources", import.meta.url),
);
const program = (name: string) => join(fixtures, name);
const start = (name: string, ...args: string[]) =>
	startProgram(process.execPath, [program(name), ...args], 20_000);

let work = "";
beforeAll(() => {
	work = mkdtempSync(join(tmpdir(), "neo-p1-fixtures-"));
});
afterAll(() => {
	rmSync(work, { recursive: true, force: true });
});

const put = (path: string, text: string) => {
	const full = join(work, path);
	mkdirSync(dirname(full), { recursive: true });
	writeFileSync(full, text);
};
const link = (path: string, target: string) => {
	const full = join(work, path);
	mkdirSync(dirname(full), { recursive: true });
	symlinkSync(target, full);
};

describe("read-all.mjs on a made-up /proc", () => {
	const NFS = "nfs 192.168.1.5:/srv/nfs/neo rw,vers=3";
	const HOST = [
		"22 1 8:1 / / rw - ext4 /dev/sda1 rw",
		"40 22 0:37 / /mnt/neo/nas rw - autofs systemd-1 rw",
		`41 40 0:38 / /mnt/neo/nas rw,nosuid - ${NFS}`,
	].join("\n");
	const IO =
		"rchar: 1\nwchar: 2\nsyscr: 3\nsyscw: 4\nread_bytes: 5\nwrite_bytes: 6\ncancelled_write_bytes: 0\n";
	const fdinfo = (mnt: number, pos = 0) =>
		`pos:\t${pos}\nflags:\t0100000\nmnt_id:\t${mnt}\nino:\t7\n`;

	const make = (pid: number, ns: number, mountinfo: string, cwd = "/") => {
		put(`proc/${pid}/comm`, `p${pid}\n`);
		put(`proc/${pid}/stat`, `${pid} (p${pid}) S 1\n`);
		put(`proc/${pid}/mountinfo`, mountinfo);
		link(`proc/${pid}/ns/mnt`, `mnt:[${ns}]`);
		link(`proc/${pid}/cwd`, cwd);
		mkdirSync(join(work, `proc/${pid}/fd`), { recursive: true });
	};
	const open = (pid: number, fd: number, target: string, info: string) => {
		link(`proc/${pid}/fd/${fd}`, target);
		put(`proc/${pid}/fdinfo/${fd}`, info);
	};

	beforeAll(() => {
		make(1, 1, HOST);
		put("proc/1/io", IO);
		// a container with a bind of a sub folder of the share, and another file system mounted below it
		make(
			100,
			2,
			[
				"480 470 0:50 / / rw - overlay overlay rw",
				// the kernel prints "/" as the root of an NFS mount, also of a bind of a sub folder
				`512 480 0:38 / /data rw - ${NFS}`,
				"513 512 0:60 / /data/other rw - tmpfs tmpfs rw",
			].join("\n"),
			"/data/other",
		);
		put("proc/100/io", IO);
		open(100, 3, "/data/f", fdinfo(512, 4096));
		open(100, 4, "/data/other/g", fdinfo(513));
		open(100, 5, "/dev/null", fdinfo(480));
		// a process of the host: a silly-renamed file, a deleted one, a working folder on the share
		make(200, 1, HOST, "/mnt/neo/nas/p1-meta");
		put("proc/200/io", IO);
		open(200, 4, "/mnt/neo/nas/.nfs000001", fdinfo(41));
		open(200, 5, "/mnt/neo/nas/gone (deleted)", fdinfo(41));
		// a namespace without the share: the same link text there means nothing; and no `io`
		make(300, 3, "480 470 0:50 / / rw - overlay overlay rw");
		open(300, 3, "/data/f", fdinfo(480));
		put("proc/self/status", "Name:\tnode\nCapBnd:\t0000000000080000\n");
	});

	const readAll = (mode: string) =>
		JSON.parse(
			execFileSync(
				process.execPath,
				[
					program("read-all.mjs"),
					"--proc",
					join(work, "proc"),
					"--mode",
					mode,
					"--rounds",
					"2",
					"--shares",
					"nas,absent",
				],
				{ encoding: "utf8" },
			),
		);

	it("finds holders by mount, not by text, and names the share path", () => {
		const out = readAll("all");
		expect(out.shares).toEqual([
			{
				name: "nas",
				point: "/mnt/neo/nas",
				mounted: true,
				dev: "0:38",
				root: "/",
			},
			{
				name: "absent",
				point: "/mnt/neo/absent",
				mounted: false,
				dev: null,
				root: null,
			},
		]);
		expect(
			out.holders.map((h: Record<string, unknown>) => [
				h.pid,
				h.kind,
				h.sharePath,
				h.deleted,
			]),
		).toEqual([
			[100, "fd", "/f", false],
			[200, "cwd", "/p1-meta", false],
			[200, "fd", "/.nfs000001", false],
			[200, "fd", "/gone", true],
		]);
		expect(out.holders[0]).toMatchObject({
			comm: "p100",
			pos: 4096,
			flags: 0o100000,
			mntId: 512,
			mountRoot: "/",
			mountPoint: "/data",
		});
		expect(out.rounds).toHaveLength(2);
		expect(out.rounds[1]).toMatchObject({
			pids: 4,
			statRead: 4,
			ioRead: 3,
			namespaces: 3,
			skippedFds: 1,
			holders: 4,
		});
		expect(out.ioReadable.sort()).toEqual([1, 100, 200]);
		expect(out.rounds[1].errors.io).toEqual({ ENOENT: 1 });
		expect(out.self.capBnd).toBe("0000000000080000");
		expect(out.oDirectory).toBeGreaterThan(0);
	});

	it("statio reads no fd, files reads no io", () => {
		const statio = readAll("statio");
		expect(statio.holders).toEqual([]);
		expect(statio.rounds[0]).toMatchObject({ fdLinks: 0, ioRead: 3 });
		const files = readAll("files");
		expect(files.rounds[0]).toMatchObject({ statRead: 0, ioRead: 0 });
		expect(files.holders).toHaveLength(4);
	});
});

describe("the fixture programs", () => {
	it("writer writes on command and keeps the file open", async () => {
		const path = join(work, "written");
		const writer = await start("writer.mjs", path, "2");
		expect(writer.pid).toBeGreaterThan(0);
		expect(statSync(path).size).toBe(0);
		writer.send();
		expect(await writer.next("done")).toMatchObject({ bytes: 2 * 1024 * 1024 });
		expect(statSync(path).size).toBe(2 * 1024 * 1024);
		await writer.stop();
	});

	it("writer --spawn writes in a child that has ended when it says done", async () => {
		const path = join(work, "spawned");
		const parent = await start("writer.mjs", "--spawn", path, "1");
		parent.send();
		const done = await parent.next("done");
		expect(done).toMatchObject({ status: 0 });
		expect(done.childPid).not.toBe(parent.pid);
		expect(statSync(path).size).toBe(1024 * 1024);
		await parent.stop();
	});

	it("reader reads the whole file on every command", async () => {
		const path = join(work, "to-read");
		writeFileSync(path, Buffer.alloc(3 * 1024 * 1024 + 5));
		const reader = await start("reader.mjs", path);
		for (let i = 0; i < 2; i++) {
			reader.send();
			expect(await reader.next("done")).toMatchObject({
				bytes: 3 * 1024 * 1024 + 5,
			});
		}
		await reader.stop();
	});

	it("hold stays in all three forms until stdin ends", async () => {
		const file = join(work, "held");
		writeFileSync(file, "held");
		for (const args of [[file], ["--pread", file], ["--dir", work]]) {
			const holder = await start("hold.mjs", ...args);
			holder.send();
			await holder.next("holding");
			await holder.stop();
		}
	});

	it("tcp-pair moves the bytes and both ends stay", async () => {
		const server = await start("tcp-pair.mjs", "server", "2");
		const client = await start(
			"tcp-pair.mjs",
			"client",
			String(server.ready.port),
			"2",
		);
		const received = await server.next("received");
		const sent = await client.next("sent");
		expect(received).toMatchObject({
			bytes: 2 * 1024 * 1024,
			localPort: server.ready.port,
			peerPort: sent.localPort,
		});
		await client.stop();
		await server.stop();
	});

	it("old-holders prints what findHolders of the given module answers", () => {
		put(
			"stub/mounts.mjs",
			"export const findHolders = async (root, point) => [{ pid: 1, comm: [root, point].join(' ') }];\n",
		);
		const out = execFileSync(
			process.execPath,
			[program("old-holders.mjs"), join(work, "stub/mounts.mjs"), "/mnt/neo/x"],
			{ encoding: "utf8" },
		);
		expect(JSON.parse(out)).toEqual([{ pid: 1, comm: "/proc /mnt/neo/x" }]);
	});
});
