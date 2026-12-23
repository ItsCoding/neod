import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Fixture /proc trees of the share-file scan, for its tests and for the busy-share holders that are built on it.

export const NAS = "192.168.1.10:/export";

/** One line of a mountinfo, with spaces escaped as the kernel does it. */
export const mountLine = (
	id: number,
	dev: string,
	mountPoint: string,
	fstype: string,
	source: string,
): string => {
	const spaced = (text: string) => text.replaceAll(" ", "\\040");
	return `${id} 1 ${dev} / ${spaced(mountPoint)} rw,relatime shared:1 - ${fstype} ${spaced(source)} rw`;
};

/** The host's table: root, the share `photos` behind its automount. */
export const HOST_MOUNTS = [
	mountLine(20, "8:2", "/", "ext4", "/dev/sda2"),
	mountLine(30, "0:40", "/mnt/neo/photos", "autofs", "systemd-1"),
	mountLine(31, "0:41", "/mnt/neo/photos", "nfs", `${NAS}/photos`),
];

/** The `cgroup` of a process in a Docker container. */
export const CONTAINER_CGROUP = `0::/system.slice/docker-${"c".repeat(64)}.scope\n`;

export interface FakeFd {
	link: string;
	/** As `fdinfo` prints it: a number, shown in octal. */
	flags?: number;
	mnt?: number;
	pos?: number;
	/** Written verbatim instead; null leaves `fdinfo/<n>` out. */
	info?: string | null;
}

export interface FakeProcess {
	pid: number;
	comm?: string;
	start?: number;
	/** The mount namespace; processes with the same one share a mountinfo. Default: the host's. */
	ns?: string;
	mounts?: string[];
	/** The text of `cgroup`; left out when not given. */
	cgroup?: string;
	cwd?: string;
	root?: string;
	fds?: Record<number, FakeFd | string>;
}

export function plantProcess(procRoot: string, p: FakeProcess): void {
	const dir = join(procRoot, String(p.pid));
	for (const folder of ["ns", "fd", "fdinfo"])
		mkdirSync(join(dir, folder), { recursive: true });
	symlinkSync(p.ns ?? "mnt:[4026531840]", join(dir, "ns", "mnt"));
	writeFileSync(
		join(dir, "mountinfo"),
		`${(p.mounts ?? HOST_MOUNTS).join("\n")}\n`,
	);
	const fields = Array.from({ length: 52 }, () => "0");
	fields[0] = "S";
	fields[19] = String(p.start ?? 1000);
	writeFileSync(
		join(dir, "stat"),
		`${p.pid} (${p.comm ?? "prog"}) ${fields.join(" ")}\n`,
	);
	writeFileSync(join(dir, "comm"), `${p.comm ?? "prog"}\n`);
	if (p.cgroup !== undefined) writeFileSync(join(dir, "cgroup"), p.cgroup);
	symlinkSync(p.cwd ?? "/", join(dir, "cwd"));
	symlinkSync(p.root ?? "/", join(dir, "root"));
	for (const [fd, given] of Object.entries(p.fds ?? {})) {
		const file = typeof given === "string" ? { link: given } : given;
		symlinkSync(file.link, join(dir, "fd", fd));
		if (file.info === null) continue;
		writeFileSync(
			join(dir, "fdinfo", fd),
			file.info ??
				`pos:\t${file.pos ?? 0}\nflags:\t0${(file.flags ?? 0o100000).toString(8)}\nmnt_id:\t${file.mnt ?? 31}\nino:\t7\n`,
		);
	}
}
