import { describe, expect, test } from "vitest";
import { findMount, isShareFolder, parseMountinfo } from "./mountinfo.js";

// Lines in the kernel's shape: NFS prints `/` as the root of every mount, also for the bound `<export>/neo-notes`, and
// the path of the mount's own root directory as the source.
const NFS =
	"192.168.1.248:/volume1/neo-host/neo-notes rw,vers=3,rsize=524288,wsize=524288,namlen=255,hard,nolock,proto=tcp,timeo=150,retrans=3,sec=sys,mountaddr=192.168.1.248,mountvers=3,mountport=52433,mountproto=tcp,local_lock=all,addr=192.168.1.248";
const HOST = `120 29 0:60 / /var/lib/neonotesnas rw,nosuid,nodev,noexec,relatime shared:384 - nfs ${NFS}`;
const EXT4_BIND =
	"914 435 8:2 /var/lib/neonotesnas /var/lib/neonotesnas rw,nosuid,relatime shared:354 master:1 - ext4 /dev/sda2 rw,errors=remount-ro";
const STACKED = [
	EXT4_BIND,
	`435 602 0:60 / /var/lib/neonotesnas rw,nosuid,nodev,noexec,relatime shared:296 master:384 - nfs ${NFS}`,
	`436 914 0:60 / /var/lib/neonotesnas rw,nosuid,nodev,noexec,relatime shared:660 master:384 - nfs ${NFS}`,
].join("\n");
const PATH = "/var/lib/neonotesnas";
const SHARE = "192.168.1.248:/volume1/neo-host";

describe("the Notes bind as the kernel prints it", () => {
	test("host namespace: one NFS entry, root /, source <export>/neo-notes", () => {
		const m = findMount(`${HOST}\n`, PATH);
		expect(m).toMatchObject({
			root: "/",
			mountPoint: PATH,
			fstype: "nfs",
			source: "192.168.1.248:/volume1/neo-host/neo-notes",
		});
		expect(isShareFolder(m, SHARE)).toBe(true);
	});

	test("neod's namespace: the ext4 bind of ReadWritePaths with the two NFS entries on top is the NFS share", () => {
		const m = findMount(`${STACKED}\n`, PATH);
		expect(m?.fstype).toBe("nfs");
		expect(isShareFolder(m, SHARE)).toBe(true);
	});

	test("the ext4 bind alone (the share is not mounted, only ReadWritePaths) is not the share", () => {
		const m = findMount(`${EXT4_BIND}\n`, PATH);
		expect(m?.fstype).toBe("ext4");
		expect(isShareFolder(m, SHARE)).toBe(false);
	});

	test("another export, another server and the whole export are not the Notes folder", () => {
		const m = findMount(`${HOST}\n`, PATH);
		expect(isShareFolder(m, "192.168.1.248:/volume1/other")).toBe(false);
		expect(isShareFolder(m, "192.168.1.9:/volume1/neo-host")).toBe(false);
		expect(isShareFolder(m, "192.168.1.248:/volume1/neo-host/neo-notes")).toBe(
			false,
		);
	});
});

describe("parseMountinfo", () => {
	test("every line is an entry, in order, with escaped spaces undone and broken lines skipped", () => {
		const text = [
			"36 35 8:2 / / rw,relatime shared:1 - ext4 /dev/sda2 rw,errors=remount-ro",
			"37 36 0:6 / /my\\040disk rw - xfs /dev/sdb1 rw",
			"garbage",
			"38 36 0:7 / /proc rw - proc proc rw",
			"",
		].join("\n");
		expect(parseMountinfo(text)).toEqual([
			{
				id: 36,
				root: "/",
				mountPoint: "/",
				fstype: "ext4",
				source: "/dev/sda2",
				dev: "8:2",
			},
			{
				id: 37,
				root: "/",
				mountPoint: "/my disk",
				fstype: "xfs",
				source: "/dev/sdb1",
				dev: "0:6",
			},
			{
				id: 38,
				root: "/",
				mountPoint: "/proc",
				fstype: "proc",
				source: "proc",
				dev: "0:7",
			},
		]);
	});

	test("an empty text has no entries", () => {
		expect(parseMountinfo("")).toEqual([]);
	});
});
