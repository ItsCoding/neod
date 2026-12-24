import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// Test support: a /sys and /proc tree in a temporary folder, written from a map of path to text. The cgroup names of libvirt hold
// literal backslashes (`machine-qemu\x2d1\x2dweb.scope`), which a map key can carry as is.

export const DOCKER_ID =
	"a531ce4ad551aef6dc112d44990c6a9b5ad53e0a08c7306f1318f28ca8b58171";

const scope = (
	cpuUsec: number,
	current: number,
	inactive: number,
	extra: Record<string, string> = {},
) => ({
	"cpu.stat": `usage_usec ${cpuUsec}\nuser_usec ${cpuUsec / 2}\nsystem_usec ${cpuUsec / 2}\n`,
	"memory.current": `${current}\n`,
	"memory.stat": `anon ${current - inactive}\nfile ${inactive}\ninactive_file ${inactive}\n`,
	"memory.max": "max\n",
	"io.stat":
		"8:0 rbytes=1000 wbytes=2000 rios=3 wios=4 dbytes=0 dios=0\n259:0 rbytes=24 wbytes=26 rios=1 wios=1\n",
	"pids.current": "7\n",
	...extra,
});

/** The standard tree of the tests: one VM, one container, two services, the user slice, and a host with 4 CPUs. */
export function standardTree(): Record<string, string> {
	const files: Record<string, string> = {
		"sys/fs/cgroup/cgroup.controllers": "cpuset cpu io memory hugetlb pids\n",
		"sys/devices/system/cpu/online": "0-3\n",
		"proc/meminfo":
			"MemTotal:       16000000 kB\nMemFree:         1000000 kB\nMemAvailable:    6000000 kB\nBuffers:          100000 kB\nCached:          5000000 kB\nSwapTotal:       2000000 kB\nSwapFree:        1500000 kB\n",
		"proc/loadavg": "0.52 0.40 0.31 2/512 12345\n",
		"proc/sys/kernel/random/boot_id": "5f3c1a2e-7a40-4d0b-9a4c-0000000000b1\n",
		"proc/diskstats":
			"   8       0 sda 10 0 100 0 20 0 200 0 0 0 0\n   8       1 sda1 1 0 8 0 1 0 8 0 0 0 0\n 259       0 nvme0n1 30 0 300 0 40 0 400 0 0 0 0\n   7       0 loop0 1 0 8 0 0 0 0 0 0 0 0\n",
		"sys/block/sda/diskseq": "2\n",
		"sys/block/sda/size": "1000215216\n",
		"sys/block/nvme0n1/diskseq": "1\n",
		"sys/block/nvme0n1/size": "2000409264\n",
		"sys/block/loop0/diskseq": "3\n",
		"proc/uptime": "86400.50 300000.00\n",
		"proc/pressure/cpu": "some avg10=1.25 avg60=0.80 avg300=0.50 total=100\n",
		"proc/pressure/memory":
			"some avg10=0.00 avg60=0.00 avg300=0.00 total=0\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n",
		"proc/pressure/io": "some avg10=3.50 avg60=2.00 avg300=1.00 total=200\n",
		"proc/mounts": [
			"/dev/nvme0n1p2 / ext4 rw,relatime 0 0",
			"/dev/nvme0n1p2 /var/lib/docker/overlay2/x ext4 rw 0 0",
			"/dev/nvme0n1p3 /mnt/data xfs rw 0 0",
			"/dev/nvme0n1p3 /mnt/data-bind xfs rw 0 0",
			"192.168.1.5:/export /mnt/neo/nas nfs4 rw 0 0",
			"tmpfs /run tmpfs rw 0 0",
			"proc /proc proc rw 0 0",
			"/dev/sdb1 /mnt/with\\040space ext4 rw 0 0",
			"",
		].join("\n"),
		"sys/class/hwmon/hwmon0/name": "coretemp\n",
		"sys/class/hwmon/hwmon0/temp1_input": "54000\n",
		"sys/class/hwmon/hwmon0/temp1_label": "Package id 0\n",
		"sys/class/hwmon/hwmon0/temp1_max": "100000\n",
		"sys/class/hwmon/hwmon0/temp2_input": "-127000\n",
		"sys/class/hwmon/hwmon1/name": "nct6798\n",
		"sys/class/hwmon/hwmon1/fan2_input": "1180\n",
		"sys/class/hwmon/hwmon1/fan3_input": "0\n",
	};
	const add = (dir: string, content: Record<string, string>) => {
		for (const [name, text] of Object.entries(content))
			files[`sys/fs/cgroup/${dir}/${name}`] = text;
	};
	add(
		"machine.slice/machine-qemu\\x2d1\\x2dweb\\x2dvm.scope",
		scope(4_000_000, 2_000_000_000, 100_000_000),
	);
	add(
		`system.slice/docker-${DOCKER_ID}.scope`,
		scope(1_000_000, 50_000_000, 10_000_000, { "memory.max": "536870912\n" }),
	);
	add("system.slice/neo.service", scope(500_000, 120_000_000, 0));
	add("system.slice/ssh.service", scope(10_000, 5_000_000, 0));
	add("user.slice", scope(250_000, 80_000_000, 0));
	return files;
}

/** Writes `files` under a fresh temporary folder and returns it. */
export function writeTree(files: Record<string, string>): string {
	const root = mkdtempSync(join(tmpdir(), "neo-cgroup-"));
	for (const [path, text] of Object.entries(files)) {
		const full = join(root, path);
		mkdirSync(dirname(full), { recursive: true });
		writeFileSync(full, text);
	}
	return root;
}
