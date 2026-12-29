import { describe, expect, test } from "vitest";
import {
	BindKey,
	bindKey,
	bindSourceProblem,
	excludesFor,
	HostFolderExclude,
	HostFolderPath,
	hostPathProblem,
	inPlaceRestoreProblem,
	isDeniedHostPath,
} from "./backup-paths.js";

const accepted = [
	"/etc",
	"/home/user/Documents",
	"/srv/data",
	"/var/lib",
	"/var/lib/neo2",
	"/var/lib/neo-other",
	"/mnt",
	"/mnt/data",
	"/media",
	"/media/usb",
	"/tmpfoo",
	"/procs",
	"/opt/with space/and,comma",
	`/${"a".repeat(1020)}`,
];

const refused: [string, string][] = [
	["/", "the root"],
	["", "empty"],
	["etc", "relative"],
	["./etc", "relative with a dot"],
	["/etc/", "trailing slash"],
	["/etc//hosts", "double slash"],
	["/etc/../root", "a .. segment"],
	["/..", "a bare .."],
	["/etc/./x", "a . segment"],
	["/proc", "/proc"],
	["/proc/1", "/proc/1"],
	["/proc/1/root", "below /proc"],
	["/sys", "/sys"],
	["/sys/kernel", "below /sys"],
	["/dev", "/dev"],
	["/dev/sda", "below /dev"],
	["/run", "/run"],
	["/run/user/1000", "below /run"],
	["/tmp", "/tmp"],
	["/tmp/x", "below /tmp"],
	["/var/lib/neo", "neod's state"],
	["/var/lib/neo/backups", "below neod's state"],
	["/etc/neo", "neod's secrets"],
	["/var/lib/neo-cloudflared", "the tunnel's folder"],
	["/var/lib/neo-gateway", "the gateway's folder"],
	["/var/lib/neo-gateway/caddy/cf-dns-token", "the Cloudflare DNS token"],
	["/var/lib/neo-caddy", "Caddy's folder"],
	["/var/lib/neo-caddy/data/caddy/pki", "Caddy's CA and TLS keys"],
	["/var/lib/libvirt", "libvirt's data"],
	["/var/lib/containerd", "containerd's data"],
	["/var/lib/containerd.neo-old", "containerd's data"],
	["/var/lib/containerd.neo-older", "containerd's data"],
	[
		"/srv/disks/disk1/neod/docker/containerd",
		"containerd's data on a data disk",
	],
	["/var/lib/docker", "docker's data"],
	["/var/lib/docker/volumes", "below docker's data"],
	["/mnt/neo", "the share mounts"],
	["/mnt/neo/nas", "a share"],
	["/media/neo", "the drive mounts"],
	["/media/neo/usb", "a drive"],
	["/etc/a\nb", "a newline"],
	["/etc/a\0b", "a NUL"],
	[`/${"a".repeat(1024)}`, "longer than 1024"],
];

describe("HostFolderPath", () => {
	test.each(accepted)("accepts %s", (path) => {
		expect(HostFolderPath.safeParse(path).success).toBe(true);
		expect(isDeniedHostPath(path)).toBe(false);
		expect(hostPathProblem(path)).toBeNull();
	});

	test.each(refused)("refuses %j (%s)", (path) => {
		expect(HostFolderPath.safeParse(path).success).toBe(false);
		expect(isDeniedHostPath(path)).toBe(true);
		expect(hostPathProblem(path)).toEqual(expect.any(String));
	});

	test("the repository's own share mount is refused when named as an extra", () => {
		const share = "/mnt/backup-share";
		expect(isDeniedHostPath(share)).toBe(false);
		expect(isDeniedHostPath(share, [share])).toBe(true);
		expect(isDeniedHostPath(`${share}/sub`, [share])).toBe(true);
		expect(isDeniedHostPath("/mnt/backup-share2", [share])).toBe(false);
		expect(hostPathProblem(`${share}/x`, [share])).toMatch(share);
	});

	test("anything that is not a string is refused without throwing", () => {
		expect(isDeniedHostPath(undefined as unknown as string)).toBe(true);
		expect(HostFolderPath.safeParse(5).success).toBe(false);
	});
});

describe("excludesFor", () => {
	test("a folder that contains a denied path leaves it out", () => {
		expect(excludesFor("/var/lib")).toEqual(
			expect.arrayContaining([
				"/var/lib/neo",
				"/var/lib/neo-cloudflared",
				"/var/lib/docker",
			]),
		);
		expect(excludesFor("/etc")).toEqual(["/etc/neo"]);
		expect(excludesFor("/mnt")).toEqual(["/mnt/neo"]);
		expect(excludesFor("/home/user")).toEqual([]);
		expect(excludesFor("/mnt/x", ["/mnt/x/share"])).toEqual(["/mnt/x/share"]);
	});
});

describe("HostFolderExclude", () => {
	test("is a short printable pattern", () => {
		expect(HostFolderExclude.safeParse("*.tmp").success).toBe(true);
		expect(HostFolderExclude.safeParse("").success).toBe(false);
		expect(HostFolderExclude.safeParse("a\nb").success).toBe(false);
		expect(HostFolderExclude.safeParse("a".repeat(257)).success).toBe(false);
	});
});

describe("inPlaceRestoreProblem", () => {
	test.each([
		"/",
		"/etc",
		"/var",
		"/var/lib",
		"/mnt",
		"/media",
		"/usr/local",
		"/boot/efi",
	])("%s is never restored in place", (path) => {
		expect(inPlaceRestoreProblem(path)).toEqual(expect.any(String));
	});

	test("a folder that holds a place a backup never reads is refused", () => {
		expect(inPlaceRestoreProblem("/mnt/x", ["/mnt/x/share"])).toMatch(
			/\/mnt\/x\/share/,
		);
	});

	test.each([
		"/srv/media",
		"/home/user/Documents",
		"/etc/nginx",
		"/mnt/data",
		"/var/www",
	])("%s may be restored in place", (path) => {
		expect(inPlaceRestoreProblem(path)).toBeNull();
	});
});

describe("bind mounts of a stack (B8)", () => {
	test("the key names the folder: readable, stable, different for different folders", () => {
		expect(bindKey("/srv/media")).toBe(bindKey("/srv/media"));
		expect(bindKey("/srv/media")).toMatch(/^srv-media-[0-9a-f]{8}$/);
		expect(bindKey("/srv/media")).not.toBe(bindKey("/srv/Media"));
		// the same readable part, still two keys
		expect(bindKey("/srv/a-b")).not.toBe(bindKey("/srv/a/b"));
		expect(BindKey.safeParse(bindKey("/srv/x y/ü")).success).toBe(true);
		expect(bindKey(`/srv/${"d".repeat(900)}`).length).toBeLessThanOrEqual(63);
	});

	test.each([
		"/srv/media",
		"/srv/media/photos",
		"/mnt/data/media",
		"/media/usb/stuff",
		"/home/user/files",
		"/opt/app/data",
	])("%s may be backed up", (path) => {
		expect(bindSourceProblem(path)).toBeNull();
	});

	test.each([
		["/", "root"],
		["/srv", "a system folder"],
		["/mnt", "a system folder"],
		["/home", "a system folder"],
		["/etc/ssh", "outside the folders"],
		["/etc/localtime", "outside the folders"],
		["/var/run/docker.sock", "outside the folders"],
		["/usr/share/x", "outside the folders"],
		["/var/lib/docker/volumes/x", "never reads"],
		["/var/lib/neo/backups", "never reads"],
		["/mnt/neo/nas/stuff", "never reads"],
		["/run/user", "never reads"],
		["/tmp/x", "never reads"],
		["/srv/../etc", "'..'"],
		["srv/x", "absolute"],
		["/srv/x/", "slash"],
	])("%s is refused", (path, why) => {
		expect(bindSourceProblem(path)).toContain(why);
	});

	test("a folder that holds a place a backup never reads is refused (it cannot be bound whole)", () => {
		expect(bindSourceProblem("/mnt/x", ["/mnt/x/share"])).toContain(
			"/mnt/x/share",
		);
	});

	test("the repository's own share is refused like every other denied place", () => {
		expect(bindSourceProblem("/srv/repo", ["/srv/repo"])).toContain(
			"never reads",
		);
	});
});

describe("neod's own places under /srv and /opt are never read (RB3 I1)", () => {
	test.each([
		"/srv/neo-state",
		"/srv/neo-state/binds/var/lib/neo",
		"/srv/neo-state/binds/root",
		"/opt/neo",
		"/opt/neo/releases/abc",
	])("%s is denied for a host folder and a bind mount", (path) => {
		expect(isDeniedHostPath(path)).toBe(true);
		expect(hostPathProblem(path)).toContain("never reads");
		expect(bindSourceProblem(path)).toContain("never reads");
		expect(inPlaceRestoreProblem(path)).toContain("never reads");
	});

	test("siblings with a longer name are fine", () => {
		expect(isDeniedHostPath("/srv/neo-statement")).toBe(false);
		expect(isDeniedHostPath("/opt/neox")).toBe(false);
	});

	test("a folder that holds them leaves them out (host folder) or is refused (bind)", () => {
		expect(excludesFor("/srv")).toContain("/srv/neo-state");
		// Docker's images on a data disk, in a backup of the whole disk
		expect(excludesFor("/srv/disks/disk1")).toEqual([
			"/srv/disks/disk1/neod/docker/containerd",
		]);
		expect(excludesFor("/opt")).toContain("/opt/neo");
		expect(bindSourceProblem("/opt")).toContain("system folder");
	});
});
