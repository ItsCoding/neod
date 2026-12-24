import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
	opBytesDelta,
	opCounts,
	opsRaised,
	parseFdinfo,
	parseMountinfo,
	parseMountstats,
	parseProcIo,
	parseSs,
	sandboxUnit,
} from "./process-sources.js";

// Where each fixture comes from (Linux v6.12, the kernel of Debian 13; iproute2 v6.12.0):
//  - io, fdinfo, mountinfo: the examples in Documentation/filesystems/proc.rst (sections 3.3, 3.8, 3.5), copied as they are.
//  - mountstats: the kernel documentation has no example of this file. Written from the format strings of fs/nfs/super.c
//    (nfs_show_stats: `\n\tevents:\t`, `\n\tbytes:\t` and eight `%Lu `) and net/sunrpc/stats.c (_print_rpc_iostats:
//    `%lu %lu %lu %llu %llu %llu %llu %llu %lu\n` after the operation's name), with the numbers of a made-up share.
//  - ss: iproute2 documents no output either. Written from the format strings of misc/ss.c (sock_details_print:
//    ` uid:%u` only when not 0, ` ino:%u` always, ` sk:%llx`; tcp_stats_print: ` bytes_sent:%llu`, ` bytes_acked:%llu`,
//    ` bytes_received:%llu`, each only when not 0).
// Neither of the two is a capture. The real-host test parses the real files with the same functions.

const IO_EXAMPLE = `rchar: 323934931
wchar: 323929600
syscr: 632687
syscw: 632675
read_bytes: 0
write_bytes: 323932160
cancelled_write_bytes: 0
`;

const FDINFO_EXAMPLE = "pos:\t0\nflags:\t0100002\nmnt_id:\t19\nino:\t63107\n";

const MOUNTINFO_EXAMPLE =
	"36 35 98:0 /mnt1 /mnt2 rw,noatime master:1 - ext3 /dev/root rw,errors=continue";

describe("process-sources parsers", () => {
	it("reads the /proc/<pid>/io example of proc.rst", () => {
		expect(parseProcIo(IO_EXAMPLE)).toEqual({
			rchar: 323934931,
			wchar: 323929600,
			syscr: 632687,
			syscw: 632675,
			readBytes: 0,
			writeBytes: 323932160,
			cancelledWriteBytes: 0,
		});
	});

	it("an io file with a missing counter, or text of a denied read, is null", () => {
		expect(parseProcIo(IO_EXAMPLE.replace("syscw: 632675\n", ""))).toBeNull();
		expect(parseProcIo("")).toBeNull();
	});

	it("reads the fdinfo example of proc.rst, flags in octal", () => {
		expect(parseFdinfo(FDINFO_EXAMPLE)).toEqual({
			pos: 0,
			flags: 0o100002,
			mntId: 19,
			ino: 63107,
		});
	});

	it("reads the pos and mnt_id of a regular file's fdinfo that has a lock line after the four", () => {
		const text = `${FDINFO_EXAMPLE.replace("pos:\t0", "pos:\t8388608")}lock:       1: FLOCK  ADVISORY  WRITE 359 00:13:11691 0 EOF\n`;
		expect(parseFdinfo(text)).toMatchObject({ pos: 8388608, mntId: 19 });
	});

	it("takes the first value of a key (the epoll and fanotify examples of proc.rst repeat pos: and ino: later in the file)", () => {
		const epoll =
			"pos:\t0\nflags:\t02\nmnt_id:\t9\nino:\t63107\ntfd:        5 events:       1d data: ffffffffffffffff pos:0 ino:61af sdev:7\n";
		expect(parseFdinfo(epoll)).toEqual({
			pos: 0,
			flags: 2,
			mntId: 9,
			ino: 63107,
		});
	});

	it("reads the mountinfo example of proc.rst", () => {
		expect(parseMountinfo(MOUNTINFO_EXAMPLE)).toEqual([
			{
				id: 36,
				parent: 35,
				dev: "98:0",
				root: "/mnt1",
				mountPoint: "/mnt2",
				options: "rw,noatime",
				optional: ["master:1"],
				fstype: "ext3",
				source: "/dev/root",
				superOptions: "rw,errors=continue",
			},
		]);
	});

	it("reads a mount with no optional field, and an nfs bind of a sub folder, and unescapes a space", () => {
		const text = [
			"41 29 0:38 / /mnt/neo/nas rw,nosuid,nodev,noexec,relatime shared:25 - nfs 192.168.1.5:/volume1/neo rw,vers=3,proto=tcp",
			// an NFS bind of a sub folder: the kernel still prints "/" as its root (fs/nfs/super.c, nfs_show_path)
			"512 480 0:38 / /data ro,relatime - nfs 192.168.1.5:/volume1/neo ro,vers=3",
			"600 480 8:1 /My\\040Files /mnt/a\\040b rw - ext4 /dev/sda1 rw",
		].join("\n");
		const [share, bind, spaced] = parseMountinfo(text);
		expect(share).toMatchObject({
			id: 41,
			dev: "0:38",
			root: "/",
			mountPoint: "/mnt/neo/nas",
			optional: ["shared:25"],
			fstype: "nfs",
		});
		expect(bind).toMatchObject({
			id: 512,
			dev: "0:38",
			root: "/",
			mountPoint: "/data",
			optional: [],
		});
		expect(spaced).toMatchObject({
			root: "/My Files",
			mountPoint: "/mnt/a b",
		});
	});

	const MOUNTSTATS = `device rootfs mounted on / with fstype rootfs
device 192.168.1.5:/volume1/neo mounted on /mnt/neo/nas with fstype nfs statvers=1.1
\topts:\trw,vers=3,rsize=1048576,wsize=1048576
\tage:\t812
\tcaps:\tcaps=0x3fe7,wtmult=4096,dtsize=4096,bsize=0,namlen=255
\tsec:\tflavor=1,pseudoflavor=1
\tevents:\t10 20 0 0 5 8 33 4 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0
\tbytes:\t4096 8192 0 0 33554432 16777216 8192 4096
\tRPC iostats version: 1.1  p/v: 100003/3 (nfs)
\txprt:\ttcp 1023 0 1 0 800 25 25 0 25 0 0 0 0
\tper-op statistics
\t        NULL: 0 0 0 0 0 0 0 0 0
\t     GETATTR: 12 12 0 1344 1344 0 5 6 0
\t        READ: 32 32 0 4608 33558528 1 700 710 0
\t       WRITE: 16 16 0 16781312 2304 1 400 410 0
\t     READDIR: 0 0 0 0 0 0 0 0 0
\t      FSSTAT: 3 3 0 300 408 0 1 1 0
`;

	it("reads the bytes line and the per-op rows of an nfs mount, and nothing of the other devices", () => {
		const entries = parseMountstats(MOUNTSTATS);
		expect(entries.map((e) => e.mountPoint)).toEqual(["/", "/mnt/neo/nas"]);
		expect(entries[0]?.bytes).toBeNull();
		const nas = entries[1];
		expect(nas?.fstype).toBe("nfs");
		expect(nas?.bytes).toEqual({
			normalRead: 4096,
			normalWrite: 8192,
			directRead: 0,
			directWrite: 0,
			serverRead: 33554432,
			serverWrite: 16777216,
			readPages: 8192,
			writePages: 4096,
		});
		expect(nas?.ops.READ).toMatchObject({
			ops: 32,
			bytesSent: 4608,
			bytesRecv: 33558528,
		});
		expect(nas && opCounts(nas)).toEqual({
			GETATTR: 12,
			READ: 32,
			WRITE: 16,
			FSSTAT: 3,
		});
	});

	it("says which operations went up between two looks and how many bytes WRITE sent", () => {
		const before = parseMountstats(MOUNTSTATS)[1];
		const after = parseMountstats(
			MOUNTSTATS.replace(
				"WRITE: 16 16 0 16781312",
				"WRITE: 48 48 0 50335744",
			).replace("FSSTAT: 3 3 0 300 408", "FSSTAT: 4 4 0 400 544"),
		)[1];
		if (!before || !after) throw new Error("fixture did not parse");
		expect(opsRaised(before, after)).toEqual({ WRITE: 32, FSSTAT: 1 });
		expect(opBytesDelta(before, after, "WRITE", "sent")).toBe(33554432);
		expect(opBytesDelta(before, after, "READ", "recv")).toBe(0);
	});

	// a socket of root (no `uid:`), one of another user, a socket without tcp_info, and IPv6
	const SS = [
		"ESTAB 0 0 127.0.0.1:41233 127.0.0.1:50922 ino:81234 sk:5 cgroup:/system.slice/sshd.service <-> cubic wscale:7,7 rto:204 bytes_sent:8388608 bytes_acked:8388609 bytes_received:12 segs_out:200",
		"ESTAB 0 0 127.0.0.1:50922 127.0.0.1:41233 uid:105 ino:81299 sk:6 <-> cubic wscale:7,7 rto:204 bytes_sent:12 bytes_acked:13 bytes_received:8388608",
		"ESTAB 0 0 192.168.1.20:874 192.168.1.5:2049 ino:4711 sk:7 <->",
		"ESTAB 0 0 [::1]:8080 [::1]:40000 uid:105 ino:90000 sk:8 <-> cubic",
	].join("\n");

	it("reads the socket inode and the byte counters of ss -tinHOe lines, and null where ss prints nothing", () => {
		const [sender, receiver, quiet, v6] = parseSs(SS);
		expect(sender).toMatchObject({
			state: "ESTAB",
			localPort: 41233,
			peerPort: 50922,
			ino: 81234,
			uid: null,
			bytesSent: 8388608,
			bytesAcked: 8388609,
			bytesReceived: 12,
		});
		expect(receiver).toMatchObject({
			localPort: 50922,
			ino: 81299,
			uid: 105,
			bytesReceived: 8388608,
		});
		expect(quiet).toMatchObject({
			peerPort: 2049,
			ino: 4711,
			bytesSent: null,
			bytesAcked: null,
			bytesReceived: null,
		});
		expect(v6).toMatchObject({ localPort: 8080, peerPort: 40000, ino: 90000 });
	});

	it("builds the sandbox unit from the real neo-helper.service: the sandbox kept, the socket dependency and the command replaced", () => {
		const real = readFileSync(
			new URL("../../install/units/neo-helper.service", import.meta.url),
			"utf8",
		);
		const unit = sandboxUnit(real, {
			execStart: "/opt/neo/node/bin/node /opt/neo-p1-test/read-all.mjs",
			stdout: "/var/log/p1.out",
			stderr: "/var/log/p1.err",
		});
		expect(unit).not.toContain("neo-helper.socket");
		expect(unit).not.toContain("/opt/neo/current/app/dist/helper/main.js");
		expect(unit.match(/^ExecStart=/gm)).toHaveLength(1);
		expect(unit).toContain("Type=oneshot");
		expect(unit).not.toMatch(/^Restart=/m);
		for (const line of [
			"User=root",
			"Group=root",
			"ProtectProc=invisible",
			"ProtectSystem=strict",
			"ProtectHome=read-only",
			"PrivateTmp=yes",
			"PrivateDevices=yes",
			"PrivateNetwork=yes",
			"RestrictAddressFamilies=AF_UNIX",
			"SystemCallFilter=@system-service",
			"SystemCallFilter=~@privileged",
			"SystemCallFilter=@chown",
			"NoNewPrivileges=yes",
		])
			expect(unit.split("\n"), line).toContain(line);
		expect(unit).toMatch(
			/^CapabilityBoundingSet=CAP_DAC_READ_SEARCH .*CAP_SYS_PTRACE$/m,
		);
		expect(unit).toMatch(
			/^ReadWritePaths=\/etc\/systemd\/system -\/mnt\/neo /m,
		);
		// comment lines of the real unit do not travel
		expect(unit).not.toContain("#");
	});

	it("builds the sandbox unit from the real neo.service without the folder systemd would remove when it stops", () => {
		const real = readFileSync(
			new URL("../../install/units/neo.service", import.meta.url),
			"utf8",
		);
		const lines = sandboxUnit(real, {
			execStart: "/usr/bin/ss -tinHOe",
			stdout: "/var/log/p1.out",
			stderr: "/var/log/p1.err",
		}).split("\n");
		for (const line of [
			"User=neo",
			"ProtectProc=invisible",
			"RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK",
			"CapabilityBoundingSet=",
			"NoNewPrivileges=yes",
		])
			expect(lines, line).toContain(line);
		// in this order: the last line gives back one call of what the second takes away, and only that one
		expect(lines.filter((l) => l.startsWith("SystemCallFilter="))).toEqual([
			"SystemCallFilter=@system-service",
			"SystemCallFilter=~@privileged @resources",
			"SystemCallFilter=capset",
		]);
		expect(lines.filter((l) => l.startsWith("RuntimeDirectory"))).toEqual([]);
		expect(lines.filter((l) => l.startsWith("ExecStart="))).toEqual([
			"ExecStart=/usr/bin/ss -tinHOe",
		]);
		expect(lines).not.toContain("[Install]");
	});
});
