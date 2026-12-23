import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createRealHelper } from "../../packages/host/src/helper-client.js";
import type { HelperClient } from "../../packages/host/src/ports.js";
import {
	DriveList,
	driveLayoutDigest,
} from "../../packages/shared/src/drives.js";
import {
	container,
	install,
	ok,
	releaseTarball,
	run,
	sh,
	skipRealHost,
} from "./helpers.js";

// `disk.drives` (Disk > Drives, read only) in the real neo-helper, installed by the real installer on the dev target, under the
// helper's own sandbox: lsblk and the mount table are read there. The dev target is a container: its root file system is an
// overlay, so no drive can be named as the system disk and the rule fails closed (every drive locked). What is checked: the answer
// has the shape, the disk that carries the container's storage is listed and locked, RAM, loop and network block devices are not
// drives, no drive is offered for change, an argument is refused, and a good answer writes no journal line. Not verified here: a
// host with a real root disk, LVM, RAID, LUKS or USB (the mock host and the fixtures of apps/server/src/helper/drives.test.ts
// cover the parsing; the NUC has the real thing).
const remote = `/var/tmp/neo-drives-test-${process.pid}`;
const NODE = "/opt/neo/node/bin/node";
const SOCKET = "/run/neo-helper/helper.sock";
const RELAY = `const s=require("net").connect(process.argv[1]);s.on("error",()=>process.exit(3));process.stdin.pipe(s);s.pipe(process.stdout);s.on("close",()=>process.exit(0));`;

/** A duplex stream wired to the helper's socket by a process in the container running as `user`. */
const relayAs = (user: string) => (): Duplex => {
	const child = spawn(
		"docker",
		["exec", "-i", "-u", user, container, NODE, "-e", RELAY, SOCKET],
		{ stdio: ["pipe", "pipe", "ignore"] },
	);
	const stream = Duplex.from({ readable: child.stdout, writable: child.stdin });
	stream.on("close", () => child.kill());
	return stream;
};

const helperAs = (user: string, timeoutMs = 30_000): HelperClient =>
	createRealHelper({ connect: relayAs(user), timeoutMs });

describe.skipIf(skipRealHost)("disk.drives on the dev target", () => {
	let work = "";

	beforeAll(() => {
		work = mkdtempSync(join(tmpdir(), "neo-drives-test-"));
		execFileSync("tar", ["-xzf", releaseTarball(), "-C", work]);
		ok(["rm", "-rf", remote]);
		ok(["mkdir", "-p", remote]);
		execFileSync("docker", ["cp", `${work}/.`, `${container}:${remote}/`]);
		const result = install(remote);
		if (result.status !== 0)
			throw new Error(
				`install.sh failed (${result.status}): ${result.err}\n${result.out}`,
			);
	}, 15 * 60_000);

	afterAll(() => {
		run(["systemctl", "stop", "neo-helper.service"]);
		run(["rm", "-rf", remote]);
		rmSync(work, { recursive: true, force: true });
	}, 120_000);

	const drives = async () =>
		DriveList.parse(await helperAs("neo").call("disk.drives", {}));

	it("answers a list of drives of the right shape, without RAM, loop or network block devices", async () => {
		const list = await drives();
		expect(list.at).toBeGreaterThan(1_700_000_000_000);
		expect(list.drives.length).toBeGreaterThan(0);
		for (const drive of list.drives) {
			expect(drive.path, drive.id).toMatch(/^\/dev\/[A-Za-z0-9._-]+$/);
			expect(drive.id).toMatch(/^[A-Za-z0-9._:-]+$/);
			expect(drive.path).not.toMatch(
				/^\/dev\/(ram|loop|nbd|zram|sr|fd|md|dm-)/,
			);
		}
		expect(new Set(list.drives.map((d) => d.id)).size).toBe(list.drives.length);
	});

	it("lists the disk that carries the container's storage, with its partition mounted, and locks it", async () => {
		// the container's /var/lib/docker is a volume on the disk of the Docker machine: that disk is the nearest thing to a root disk
		const source = sh("findmnt -n -o SOURCE /var/lib/docker")
			.trim()
			.replace(/\[.*\]$/, "");
		expect(source).toMatch(/^\/dev\/[a-z0-9]+$/);
		const parent = sh(`lsblk -n -o PKNAME ${source}`).trim();
		const list = await drives();
		const disk = list.drives.find((d) => d.path === `/dev/${parent}`);
		expect(
			disk,
			`/dev/${parent} in ${list.drives.map((d) => d.path)}`,
		).toBeDefined();
		const partition = disk?.partitions.find((p) => p.path === source);
		expect(partition?.mountpoints).toContain("/var/lib/docker");
		expect(partition?.use).toContain("mounted");
		expect(disk?.use).toContain("mounted");
		expect(disk?.changeable).toBe(false);
		expect(disk?.lockedReason).toMatch(/^A partition is mounted at \//);
	});

	it("offers no drive for change: the root file system is an overlay, so nothing is known to be free", async () => {
		const list = await drives();
		expect(list.drives.filter((d) => d.changeable)).toEqual([]);
		for (const drive of list.drives) expect(drive.lockedReason).toBeTruthy();
	});

	/** One raw request line to the helper as the neo user (the client would refuse a bad argument before it was sent). */
	const raw = (
		args: unknown,
	): Promise<{ ok: boolean; error?: { code: string } }> =>
		new Promise((resolve, reject) => {
			const child = spawn(
				"docker",
				["exec", "-i", "-u", "neo", container, NODE, "-e", RELAY, SOCKET],
				{ stdio: ["pipe", "pipe", "ignore"] },
			);
			let text = "";
			// The connection stays open until the answer is in: a closed connection ends the operation.
			child.stdout.on("data", (chunk: Buffer) => {
				text += chunk.toString("utf8");
				if (!text.includes("\n")) return;
				child.kill();
				try {
					resolve(JSON.parse(text.trim()));
				} catch (error) {
					reject(error);
				}
			});
			child.on("error", reject);
			child.stdin.write(
				`${JSON.stringify({ v: 1, id: "t-drives", op: "disk.drives", args })}\n`,
			);
		});

	it("takes no argument: the helper itself refuses one", async () => {
		await expect(
			helperAs("neo").call("disk.drives", { path: "/dev/vda" } as never),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(await raw({ path: "/dev/vda" })).toMatchObject({
			ok: false,
			error: { code: "INVALID" },
		});
		expect(await raw("/dev/vda")).toMatchObject({ ok: false });
		expect(await raw({})).toMatchObject({ ok: true });
	});

	it("a good answer writes no journal line (the page asks every 5 s); a refusal does", async () => {
		const lines = () =>
			sh(
				"journalctl -u neo-helper.service --no-pager -o cat | grep -c 'op=disk.drives' || true",
			).trim();
		const before = Number(lines());
		await drives();
		await drives();
		expect(Number(lines())).toBe(before);
		await raw({ path: "/dev/vda" });
		// the journal takes a moment
		const deadline = Date.now() + 15_000;
		while (Number(lines()) === before && Date.now() < deadline)
			await new Promise((r) => setTimeout(r, 500));
		expect(Number(lines())).toBe(before + 1);
	});

	it("only the neo group may ask", async () => {
		await expect(
			helperAs("nobody").call("disk.drives", {}),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});

	// ---- the operations (D2) ---------------------------------------------------------------------------------------------
	// A loop device on a sparse file stands in for a drive. It counts as one (removable, free of the system rule) only while the
	// root-owned file /etc/neo/drives-allow-loop exists: the test aid of the helper, absent on a real install. The container has no
	// udev, so the device nodes of new partitions are made by `keepNodes` (the kernel knows the partitions; only /dev lacks them).
	// Every program runs where the helper runs it on a real host: in a transient unit outside its sandbox.
	describe("drive operations on a loop device", () => {
		const ALLOW = "/etc/neo/drives-allow-loop";
		const IMAGE = `/var/tmp/neo-drives-ops-${process.pid}.img`;
		let loop = "";
		let loopName = "";
		let pump: ReturnType<typeof setInterval> | undefined;

		/**
		 * Keeps the /dev node of every partition of the loop device as the kernel has it (no udev here): makes a missing one, and
		 * replaces one with old numbers (a second read of the table gives the partitions new minor numbers; the node stays).
		 */
		const makeNodes = () => {
			if (loopName === "") return;
			run([
				"bash",
				"-c",
				`for d in /sys/block/${loopName}/${loopName}p*; do [ -e "$d/dev" ] || continue; n=$(basename "$d"); want=$(cat "$d/dev"); if [ -e "/dev/$n" ] && [ "$(stat -c %Hr:%Lr "/dev/$n")" != "$want" ]; then rm -f "/dev/$n"; fi; [ -e "/dev/$n" ] || mknod "/dev/$n" b "$(cut -d: -f1 <<<"$want")" "$(cut -d: -f2 <<<"$want")"; done`,
			]);
		};
		const keepNodes = () => {
			pump = setInterval(makeNodes, 700);
		};
		const stopNodes = () => {
			if (pump) clearInterval(pump);
			pump = undefined;
		};

		const helper = () => helperAs("neo", 180_000);
		const list = async () =>
			DriveList.parse(await helper().call("disk.drives", {}));
		const mine = async () => {
			const found = (await list()).drives.find((d) => d.path === loop);
			if (!found) throw new Error(`${loop} is not listed`);
			return found;
		};
		/**
		 * What the page sends as `expect`: the layout digest of the drive as listed now. The helper computes it again from its own
		 * fresh read outside the sandbox, so this also checks that the two reads agree on this host. A drive that is not listed has
		 * no digest (any value: the helper answers NOT_FOUND first).
		 */
		const digest = async (driveId: string): Promise<string> => {
			const found = (await list()).drives.find((d) => d.id === driveId);
			return found ? driveLayoutDigest(found) : "0".repeat(32);
		};
		const blkid = (path: string, key: string) =>
			sh(`blkid -p -o value -s ${key} ${path} || true`).trim();

		beforeAll(() => {
			ok(["truncate", "-s", "256M", IMAGE]);
			loop = ok(["losetup", "-P", "--find", "--show", IMAGE]).trim();
			loopName = loop.replace("/dev/", "");
			sh(`install -m 0644 -o root -g root /dev/null ${ALLOW}`);
		}, 60_000);

		afterAll(() => {
			stopNodes();
			run(["bash", "-c", `umount /media/neo/* 2>/dev/null || true`]);
			run(["rm", "-f", ALLOW]);
			if (loop !== "") run(["losetup", "-d", loop]);
			run([
				"bash",
				"-c",
				`rm -f /dev/${loopName}p* ${IMAGE}; rmdir /media/neo/* 2>/dev/null || true`,
			]);
		}, 60_000);

		it("lists the loop device as a removable, changeable drive (with the file); the disk behind the container's storage stays locked", async () => {
			const drive = await mine();
			expect(drive.removable).toBe(true);
			expect(drive.changeable).toBe(true);
			expect(drive.sizeBytes).toBe(256 * 1024 * 1024);
			const list_ = await list();
			// the file systems this host can make: ext4 at least, the others when stage 63 could install their tools
			expect(list_.formats).toContain("ext4");
			const source = sh("findmnt -n -o SOURCE /var/lib/docker")
				.trim()
				.replace(/\[.*\]$/, "");
			const parent = sh(`lsblk -n -o PKNAME ${source}`).trim();
			const real = list_.drives.find((d) => d.path === `/dev/${parent}`);
			expect(real?.changeable).toBe(false);
		});

		it("refuses the disk that holds the container's storage for every operation, and a drive that is not there", async () => {
			const source = sh("findmnt -n -o SOURCE /var/lib/docker")
				.trim()
				.replace(/\[.*\]$/, "");
			const parent = sh(`lsblk -n -o PKNAME ${source}`).trim();
			const real = (await list()).drives.find(
				(d) => d.path === `/dev/${parent}`,
			);
			if (!real) throw new Error(`/dev/${parent} is not listed`);
			const before = blkid(source, "TYPE");
			const h = helper();
			const locked = { code: "CONFLICT" };
			await expect(
				h.call("drive.format", {
					target: real.path,
					driveId: real.id,
					expect: await digest(real.id),
					fs: "ext4",
					label: "",
				}),
			).rejects.toMatchObject(locked);
			await expect(
				h.call("drive.format", {
					target: source,
					driveId: real.id,
					expect: await digest(real.id),
					fs: "ext4",
					label: "",
				}),
			).rejects.toMatchObject(locked);
			await expect(
				h.call("drive.partition", {
					driveId: real.id,
					expect: await digest(real.id),
					table: "gpt",
					parts: [{ sizeBytes: "rest", fs: "ext4", label: "" }],
				}),
			).rejects.toMatchObject(locked);
			await expect(
				h.call("drive.mount", {
					partition: source,
					driveId: real.id,
					expect: await digest(real.id),
				}),
			).rejects.toMatchObject(locked);
			await expect(
				h.call("drive.unmount", {
					partition: source,
					driveId: real.id,
					expect: await digest(real.id),
				}),
			).rejects.toMatchObject(locked);
			await expect(
				h.call("drive.eject", {
					driveId: real.id,
					expect: await digest(real.id),
				}),
			).rejects.toMatchObject(locked);
			// nothing happened to it
			expect(blkid(source, "TYPE")).toBe(before);
			// a drive that is not there, a partition of another drive, a path that is not a device
			await expect(
				h.call("drive.eject", {
					driveId: "no-such-drive-1",
					expect: "0".repeat(32),
				}),
			).rejects.toMatchObject({ code: "NOT_FOUND" });
			const mineNow = await mine();
			await expect(
				h.call("drive.mount", {
					partition: source,
					driveId: mineNow.id,
					expect: await digest(mineNow.id),
				}),
			).rejects.toMatchObject({ code: "INVALID" });
			await expect(
				h.call("drive.mount", {
					partition: "/etc/passwd",
					driveId: mineNow.id,
					expect: await digest(mineNow.id),
				} as never),
			).rejects.toMatchObject({ code: "INVALID" });
		});

		it("partitions into two, formats each, mounts, writes, unmounts and ejects", async () => {
			const drive = await mine();
			keepNodes();
			let made: Awaited<ReturnType<ReturnType<typeof helper>["call"]>>;
			try {
				made = await helper().call("drive.partition", {
					driveId: drive.id,
					expect: await digest(drive.id),
					table: "gpt",
					parts: [
						{ sizeBytes: 100 * 1024 * 1024, fs: "ext4", label: "files" },
						{ sizeBytes: "rest", fs: "vfat", label: "share" },
					],
				});
			} finally {
				stopNodes();
			}
			const parts = (made as { partitions: { path: string }[] }).partitions;
			expect(parts.map((p) => p.path)).toEqual([`${loop}p1`, `${loop}p2`]);
			// what is on the device now, read by the kernel and blkid, not by neo
			expect(blkid(`${loop}p1`, "TYPE")).toBe("ext4");
			expect(blkid(`${loop}p1`, "LABEL")).toBe("files");
			expect(blkid(`${loop}p2`, "TYPE")).toBe("vfat");
			expect(blkid(`${loop}p2`, "LABEL")).toBe("SHARE");
			// GPT type of a Linux file system and of "basic data"
			expect(blkid(`${loop}p1`, "PART_ENTRY_TYPE")).toBe(
				"0fc63daf-8483-4772-8e79-3d69d8477de4",
			);
			expect(blkid(`${loop}p2`, "PART_ENTRY_TYPE")).toBe(
				"ebd0a0a2-b9e5-4433-87c0-68b6b72699c7",
			);
			const after = await mine();
			expect(after.table).toBe("gpt");
			// fsType and label of the listing come from udev data, which this container does not have;
			// the signatures themselves were checked with blkid above
			expect(after.partitions.map((p) => p.path)).toEqual([
				`${loop}p1`,
				`${loop}p2`,
			]);

			// mount the ext4 partition: where, how, who owns it, and that the host (not the helper's sandbox) has it
			const mounted = await helper().call("drive.mount", {
				partition: `${loop}p1`,
				driveId: after.id,
				expect: await digest(after.id),
			});
			expect(mounted.mountPoint).toBe("/media/neo/files");
			const options = sh("findmnt -n -o OPTIONS /media/neo/files").trim();
			expect(options).toMatch(/\brw\b/);
			expect(options).toContain("nosuid");
			expect(options).toContain("nodev");
			// an ext4 mount does not take the superblock's error behaviour (a stick that asks for errors=panic must not panic the host)
			expect(options).toContain("errors=remount-ro");
			expect(sh("stat -c '%U:%G %a' /media/neo/files").trim()).toMatch(
				/^neo:neo 755$/,
			);
			// the neo user writes to it (the file service runs as neo)
			ok(["bash", "-c", "echo hello > /media/neo/files/hello.txt"], "neo");
			expect(sh("cat /media/neo/files/hello.txt").trim()).toBe("hello");
			// a process that started before the mount (a neo.service in its own namespace) sees it too
			const mainPid = sh(
				"systemctl show -p MainPID --value neo.service 2>/dev/null || true",
			).trim();
			// (needs a shared root: a systemd host has one, the Docker dev target's root is private, so the
			// mount stays in the host's namespace there and the check does not apply)
			const rootShared = sh("findmnt -n -o PROPAGATION /").trim() === "shared";
			if (rootShared && /^[1-9]\d*$/.test(mainPid))
				expect(
					sh(`nsenter -t ${mainPid} -m cat /media/neo/files/hello.txt`).trim(),
				).toBe("hello");

			// mounted: the drive is locked for format and partition, the page can say why, and a second mount is refused
			const locked = await mine();
			// (the listing reads in the helper's own namespace, which sees the mount only with a shared root;
			// the operations below read outside it and refuse either way)
			if (rootShared) {
				expect(locked.changeable).toBe(false);
				expect(locked.lockedReason).toBe(
					"A partition is mounted at /media/neo/files",
				);
			}
			await expect(
				helper().call("drive.format", {
					target: `${loop}p2`,
					driveId: locked.id,
					expect: await digest(locked.id),
					fs: "exfat",
					label: "x",
				}),
			).rejects.toMatchObject({ code: "CONFLICT" });
			await expect(
				helper().call("drive.mount", {
					partition: `${loop}p1`,
					driveId: locked.id,
					expect: await digest(locked.id),
				}),
			).rejects.toMatchObject({ code: "CONFLICT" });

			// busy: a shell inside the mount holds it
			const holder = spawn(
				"docker",
				["exec", container, "bash", "-c", "cd /media/neo/files && sleep 331"],
				{ stdio: "ignore" },
			);
			await new Promise((r) => setTimeout(r, 1500));
			await expect(
				helper().call("drive.unmount", {
					partition: `${loop}p1`,
					driveId: locked.id,
					expect: await digest(locked.id),
				}),
			).rejects.toMatchObject({
				code: "CONFLICT",
				message: expect.stringMatching(/still using/),
			});
			holder.kill();
			run(["pkill", "-f", "sleep 331"]);
			await new Promise((r) => setTimeout(r, 500));

			await helper().call("drive.unmount", {
				partition: `${loop}p1`,
				driveId: locked.id,
				expect: await digest(locked.id),
			});
			expect(run(["findmnt", "/media/neo/files"]).status).not.toBe(0);
			expect(run(["test", "-e", "/media/neo/files"]).status).not.toBe(0);

			// the data survived: mount again, read it, and eject (which unmounts)
			await helper().call("drive.mount", {
				partition: `${loop}p1`,
				driveId: locked.id,
				expect: await digest(locked.id),
			});
			expect(sh("cat /media/neo/files/hello.txt").trim()).toBe("hello");
			const ejected = await helper().call("drive.eject", {
				driveId: locked.id,
				expect: await digest(locked.id),
			});
			// a loop device has no switch to turn it off: unmounted and flushed, not powered off
			expect(ejected).toEqual({ poweredOff: false });
			expect(run(["findmnt", "/media/neo/files"]).status).not.toBe(0);
			expect(run(["test", "-e", "/media/neo/files"]).status).not.toBe(0);
		}, 240_000);

		it("formats one partition and the whole device, and journals every call", async () => {
			const drive = await mine();
			const h = helper();
			await h.call("drive.format", {
				target: `${loop}p2`,
				driveId: drive.id,
				expect: await digest(drive.id),
				fs: "ext4",
				label: "again",
			});
			expect(blkid(`${loop}p2`, "TYPE")).toBe("ext4");
			expect(blkid(`${loop}p2`, "LABEL")).toBe("again");
			// the first partition is untouched
			expect(blkid(`${loop}p1`, "LABEL")).toBe("files");
			// a label that does not fit, a file system that is not offered
			await expect(
				h.call("drive.format", {
					target: `${loop}p2`,
					driveId: drive.id,
					expect: await digest(drive.id),
					fs: "vfat",
					label: "x".repeat(12),
				} as never),
			).rejects.toMatchObject({ code: "INVALID" });
			// the whole device: a file system straight on it, no table
			await h.call("drive.format", {
				target: loop,
				driveId: drive.id,
				expect: await digest(drive.id),
				fs: "ext4",
				label: "whole",
			});
			expect(blkid(loop, "TYPE")).toBe("ext4");
			expect(blkid(loop, "LABEL")).toBe("whole");
			const journal = sh(
				"journalctl -u neo-helper.service --no-pager -o cat | grep -c 'op=drive\\.' || true",
			);
			expect(Number(journal.trim())).toBeGreaterThanOrEqual(8);
			expect(
				sh(
					"journalctl -u neo-helper.service --no-pager -o cat | grep 'op=drive.format' | grep -c 'ok=true' || true",
				).trim(),
			).not.toBe("0");
		}, 120_000);

		it("the loop device is a drive only while the root-owned file is there and nobody else can write it", async () => {
			const id = (await mine()).id;
			// not a regular file of root's: a group-writable file, a link, a missing file
			sh(`chmod 0664 ${ALLOW}`);
			expect((await list()).drives.some((d) => d.path === loop)).toBe(false);
			await expect(
				helper().call("drive.eject", {
					driveId: id,
					expect: await digest(id),
				}),
			).rejects.toMatchObject({ code: "NOT_FOUND" });
			sh(`chmod 0644 ${ALLOW}`);
			expect((await list()).drives.some((d) => d.path === loop)).toBe(true);
			sh(`mv ${ALLOW} ${ALLOW}.real && ln -s ${ALLOW}.real ${ALLOW}`);
			expect((await list()).drives.some((d) => d.path === loop)).toBe(false);
			sh(`rm ${ALLOW} && mv ${ALLOW}.real ${ALLOW}`);
			expect((await list()).drives.some((d) => d.path === loop)).toBe(true);
			sh(`rm ${ALLOW}`);
			expect((await list()).drives.some((d) => d.path === loop)).toBe(false);
			await expect(
				helper().call("drive.format", {
					target: loop,
					driveId: id,
					expect: await digest(id),
					fs: "ext4",
					label: "",
				}),
			).rejects.toMatchObject({ code: "NOT_FOUND" });
			// back for afterAll
			sh(`install -m 0644 -o root -g root /dev/null ${ALLOW}`);
		}, 60_000);
	});
});
