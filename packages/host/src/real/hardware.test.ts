import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { createHardwareDriver } from "./hardware.js";
import { MINI_PC } from "./hwmon-fixture.js";

const roots: string[] = [];
const scratch = (): string => {
	const dir = mkdtempSync(join(tmpdir(), "neo-hw-"));
	roots.push(dir);
	return dir;
};
afterAll(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});
const copyOfNuc = (): string => {
	const dir = scratch();
	cpSync(MINI_PC, dir, { recursive: true });
	return dir;
};
const put = (root: string, path: string, content: string): void => {
	mkdirSync(dirname(join(root, path)), { recursive: true });
	writeFileSync(join(root, path), content);
};

describe("createHardwareDriver on the mini PC tree", () => {
	const driver = createHardwareDriver({ root: MINI_PC, now: () => 1234 });

	test("reads 12 threads with clocks, siblings, cores and idle states", async () => {
		const { threads, at } = await driver.read();
		expect(at).toBe(1234);
		expect(threads).toHaveLength(12);
		expect(threads.map((t) => t.core)).toEqual([
			0, 0, 2, 2, 4, 4, 6, 6, 8, 8, 10, 10,
		]);
		expect(threads[5]?.mhz).toBeCloseTo(1920.717);
		expect(threads[0]).toMatchObject({
			busy: 26897713 + 3246 + 3024809 + 229579,
		});
		// the deepest state of cpu0 is C3 (344555286827 us in the fixture)
		expect(threads[0]?.deepIdleUs).toBe(344555286827);
	});

	test("Tctl 55.75 C and the amdgpu numbers", async () => {
		const { temps, gpu } = await driver.read();
		expect(temps).toContainEqual({
			chip: "k10temp",
			label: "Tctl",
			celsius: 55.75,
			highCelsius: null,
		});
		expect(temps).toContainEqual({
			chip: "amdgpu",
			label: "edge",
			celsius: 44,
			highCelsius: null,
		});
		expect(gpu).toMatchObject({ mhz: 400, tempC: 44, powerW: 17 });
	});

	test("GPU memory and busy from drm card0", async () => {
		const { gpu } = await driver.read();
		expect(gpu).toMatchObject({
			busyPct: 0,
			vramUsed: 17502208,
			vramTotal: 536870912,
			gttUsed: 12816384,
			gttTotal: 16525815808,
		});
	});

	test("memory counters, disks (sda only) and the four NFS mounts", async () => {
		const reading = await driver.read();
		expect(reading.memory).toMatchObject({
			swapInPages: 20741633,
			swapOutPages: 22138059,
			majFaults: 12977448,
			oomKills: 0,
		});
		expect(reading.memory.dirtyBytes).toBeGreaterThanOrEqual(0);
		expect(reading.disks.map((d) => d.name)).toEqual(["sda"]);
		// docker, nas and neonotesnas report one superblock: one entry that lists the other two mount points
		expect(reading.nfs.map((m) => m.name)).toEqual(["docker", "movies"]);
		expect(reading.nfs[0]?.also).toEqual([
			"/mnt/neo/nas",
			"/var/lib/neonotesnas",
		]);
		expect(reading.nfs[1]).toMatchObject({
			readBytes: 705855309096,
			writeBytes: 0,
		});
	});

	test("TCP counters, conntrack and open files", async () => {
		const { network } = await driver.read();
		expect(network).toEqual({
			tcpRetrans: 161515,
			tcpInErrs: 1465,
			established: 6,
			conntrack: 148,
			conntrackMax: 262144,
			openFiles: 2688,
		});
	});

	test("every source is ok on the mini PC tree", async () => {
		const { sources } = await driver.read();
		for (const [name, status] of Object.entries(sources))
			expect(status, name).toEqual({ ok: true, reason: null });
	});

	test("facts: pstate active, governor powersave, boost on, energy profile performance, the model, 12 threads on 6 cores", async () => {
		expect(await driver.facts()).toEqual({
			pstateMode: "active",
			governor: "powersave",
			boost: "on",
			energyProfile: "performance",
			cpuModel: "AMD Ryzen 5 5600U with Radeon Graphics",
			threadCount: 12,
			coreCount: 6,
		});
	});
});

describe("createHardwareDriver without files", () => {
	test("an empty root gives empty lists and a reason per source, and never throws", async () => {
		const driver = createHardwareDriver({ root: scratch() });
		const reading = await driver.read();
		expect(reading.threads).toEqual([]);
		expect(reading.temps).toEqual([]);
		expect(reading.gpu).toBeNull();
		expect(reading.disks).toEqual([]);
		expect(reading.nfs).toEqual([]);
		expect(reading.memory).toEqual({
			swapInPages: null,
			swapOutPages: null,
			majFaults: null,
			oomKills: null,
			dirtyBytes: null,
		});
		expect(reading.network.tcpRetrans).toBeNull();
		for (const [name, status] of Object.entries(reading.sources)) {
			expect(status.ok, name).toBe(false);
			expect(status.reason, name).toMatch(/\S/);
		}
		expect(await driver.facts()).toEqual({
			pstateMode: null,
			governor: null,
			boost: null,
			energyProfile: null,
			cpuModel: null,
			threadCount: 0,
			coreCount: 0,
		});
	});

	test("a root that does not exist is the same as an empty one", async () => {
		const reading = await createHardwareDriver({
			root: join(scratch(), "nope"),
		}).read();
		expect(reading.threads).toEqual([]);
	});

	test("a missing cpufreq directory leaves mhz null and says why in sources.cpufreq", async () => {
		const root = copyOfNuc();
		for (let i = 0; i < 12; i += 1)
			rmSync(join(root, `sys/devices/system/cpu/cpu${i}/cpufreq`), {
				recursive: true,
				force: true,
			});
		const reading = await createHardwareDriver({ root }).read();
		expect(reading.threads).toHaveLength(12);
		expect(reading.threads.every((t) => t.mhz === null)).toBe(true);
		expect(reading.sources.cpufreq?.ok).toBe(false);
		expect(reading.sources.cpufreq?.reason).toMatch(/clock/);
		expect(reading.sources.cpu?.ok).toBe(true);
	});

	test("a missing GPU and sensors give null and a sentence, the CPU is untouched", async () => {
		const root = copyOfNuc();
		rmSync(join(root, "sys/class"), { recursive: true });
		const reading = await createHardwareDriver({ root }).read();
		expect(reading.gpu).toBeNull();
		expect(reading.temps).toEqual([]);
		expect(reading.sources.gpu?.ok).toBe(false);
		expect(reading.sources.temperature?.ok).toBe(false);
		expect(reading.threads).toHaveLength(12);
	});

	test("without a deep idle state the thread has null idle time", async () => {
		const root = copyOfNuc();
		rmSync(join(root, "sys/devices/system/cpu/cpu3/cpuidle"), {
			recursive: true,
		});
		const reading = await createHardwareDriver({ root }).read();
		expect(reading.threads[3]?.deepIdleUs).toBeNull();
		expect(reading.threads[2]?.deepIdleUs).not.toBeNull();
		expect(reading.sources.cpuidle?.ok).toBe(true);
	});

	test("a non-NFS system has no mounts and says so", async () => {
		const root = copyOfNuc();
		put(
			root,
			"proc/self/mountstats",
			"device /dev/sda2 mounted on / with fstype ext4\n",
		);
		const reading = await createHardwareDriver({ root }).read();
		expect(reading.nfs).toEqual([]);
		expect(reading.sources.nfs).toEqual({
			ok: false,
			reason: "No NFS shares are mounted.",
		});
	});
});

describe("createHardwareDriver bounds and names", () => {
	test("a file bigger than the bound is cut, not read in full", async () => {
		const root = copyOfNuc();
		// 1 MiB of padding, then a thread line: the line is past the bound, so it is not seen
		put(root, "proc/stat", `${"x".repeat(1024 * 1024)}\ncpu0 1 1 1 1\n`);
		const reading = await createHardwareDriver({ root }).read();
		expect(reading.threads).toEqual([]);
		put(root, "proc/stat", `cpu0 1 1 1 1\n${"x".repeat(2 * 1024 * 1024)}`);
		expect((await createHardwareDriver({ root }).read()).threads).toHaveLength(
			1,
		);
	});

	test("never more than 256 threads", async () => {
		const root = scratch();
		put(
			root,
			"proc/stat",
			Array.from({ length: 300 }, (_, i) => `cpu${i} 1 1 1 1`).join("\n"),
		);
		expect((await createHardwareDriver({ root }).read()).threads).toHaveLength(
			256,
		);
	});

	test("directory names are matched against a pattern before they are opened", async () => {
		const root = copyOfNuc();
		// an entry named like a path trick, and one that is only a similar name, are never opened
		put(root, "sys/class/hwmon/hwmon9x/name", "evil");
		put(root, "sys/class/hwmon/hwmon9x/temp1_input", "99000");
		put(root, "sys/class/hwmon/..hwmon1/name", "evil2");
		const reading = await createHardwareDriver({ root }).read();
		expect(reading.temps.map((t) => t.chip)).not.toContain("evil");
		expect(reading.temps.map((t) => t.chip)).not.toContain("evil2");
	});

	test("a symlinked hwmon directory (as sysfs has them) is read", async () => {
		const root = scratch();
		put(root, "sys/devices/pci0000:00/hwmon/hwmon3/name", "k10temp\n");
		put(root, "sys/devices/pci0000:00/hwmon/hwmon3/temp1_input", "61000\n");
		put(root, "sys/devices/pci0000:00/hwmon/hwmon3/temp1_label", "Tctl\n");
		mkdirSync(join(root, "sys/class/hwmon"), { recursive: true });
		symlinkSync(
			join(root, "sys/devices/pci0000:00/hwmon/hwmon3"),
			join(root, "sys/class/hwmon/hwmon3"),
		);
		const reading = await createHardwareDriver({ root }).read();
		expect(reading.temps).toEqual([
			{ chip: "k10temp", label: "Tctl", celsius: 61, highCelsius: null },
		]);
	});

	test("two mounts that sanitise to one name get distinct series names", async () => {
		const root = scratch();
		const stat = (path: string) =>
			`device a:${path.replaceAll(" ", "_")} mounted on ${path} with fstype nfs statvers=1.1\n\tbytes:\t0 0 0 0 1 1 0 0\n`;
		put(
			root,
			"proc/self/mountstats",
			stat("/mnt/A B") + stat("/srv/a-b") + stat("/srv/A_B"),
		);
		const names = (await createHardwareDriver({ root }).read()).nfs.map(
			(m) => m.name,
		);
		expect(names).toEqual(["a-b", "a-b-2", "a-b-3"]);
	});

	test("a mount point with spaces (printed as \\040) uses its last part", async () => {
		const root = scratch();
		put(
			root,
			"proc/self/mountstats",
			"device a:/x mounted on /mnt/my\\040share with fstype nfs statvers=1.1\n\tbytes:\t0 0 0 0 1 1 0 0\n",
		);
		expect(
			(await createHardwareDriver({ root }).read()).nfs.map((m) => m.name),
		).toEqual(["my-share"]);
	});

	test("the second read of a thread does not read its topology again (what does not change is kept)", async () => {
		const root = copyOfNuc();
		const driver = createHardwareDriver({ root });
		await driver.read();
		rmSync(join(root, "sys/devices/system/cpu/cpu0/topology"), {
			recursive: true,
		});
		expect((await driver.read()).threads[1]?.core).toBe(0);
	});
});

describe("the driver module", () => {
	test("uses no shell and starts no program", async () => {
		const { readFileSync } = await import("node:fs");
		const source = readFileSync(
			join(import.meta.dirname, "hardware.ts"),
			"utf8",
		);
		expect(source).not.toMatch(/child_process|execFile|spawn|exec\(/);
	});
});
