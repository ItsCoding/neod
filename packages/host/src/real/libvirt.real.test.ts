import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { openDb } from "../../../../apps/server/src/db/open.js";
import { permissiveGuard } from "../../../../apps/server/src/machines/guard.js";
import { MachineService } from "../../../../apps/server/src/machines/service.js";
import { pointBetween } from "../../../../apps/server/src/machines/vm-metrics.js";
import {
	run,
	skipRealHost,
} from "../../../../tests/integration-real/helpers.js";
import {
	dockerExec,
	dockerSpawn,
	ensureVmHost,
	realFixture,
	removeContractLeftovers,
	rootVirsh,
	stopEventProcesses,
} from "../../../../tests/integration-real/vm-host.js";
import { runVmContract } from "../contract/vm.contract.js";
import type { VmEvent } from "../ports.js";
import { createRealVm } from "./libvirt.js";

// The real libvirt driver against the dev target (arm64, TCG): its virsh calls run inside the container as `neo`
// (tests/integration-real/vm-host.ts). The contract suite is the same one the mock passes.

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

describe.skipIf(skipRealHost)("libvirt driver on a real host", () => {
	// A neod that an earlier file installed merges every backup layer whose job it does not know, so also the ones these
	// cases make, at any time (`stopEventProcesses` ends its event stream too, and it looks again on that): stopped meanwhile.
	let neodRan = false;
	beforeAll(() => {
		ensureVmHost();
		neodRan =
			run(["systemctl", "is-active", "neo.service"]).out.trim() === "active";
		if (neodRan)
			expect(run(["systemctl", "stop", "neo.service"]).status).toBe(0);
		removeContractLeftovers();
	}, 900_000);
	afterAll(() => {
		stopEventProcesses();
		removeContractLeftovers();
		if (neodRan)
			expect(run(["systemctl", "start", "neo.service"]).status).toBe(0);
	});

	runVmContract("libvirt", () => realFixture(), [
		"core",
		"storage",
		"hardware",
		"snapshots",
		"safety",
		"backup",
		"stats",
		"console",
		"guest",
	]);

	test("capabilities describe the dev target", async () => {
		const caps = await createRealVm({ exec: dockerExec }).capabilities();
		expect(caps).toMatchObject({
			arch: "aarch64",
			accel: "tcg",
			natAvailable: true,
			secureBoot: false,
			tpmLiveSnapshots: false,
		});
		expect(caps.presets).toEqual(["linux", "other"]);
		expect(caps.libvirtVersion).toMatch(/^11\./);
		expect(caps.qemuVersion).toMatch(/^10\./);
		expect(caps.hostThreads).toBeGreaterThan(0);
		expect(caps.bridges).not.toContain("virbr0");
	});

	test("an uploaded 3 MiB file becomes a raw volume in neo-iso with the same bytes", async () => {
		const driver = createRealVm({ exec: dockerExec });
		const file = "/tmp/ct-upload3m.part";
		const back = "/tmp/ct-upload3m.back";
		try {
			expect(
				run(["bash", "-c", `head -c 3145728 /dev/urandom > ${file}`], "neo")
					.status,
			).toBe(0);
			// What the iso.upload job does with the staging file.
			await driver.createVolume("neo-iso", "ct-upload3m.iso", 3145728, "raw");
			await driver.uploadVolume("neo-iso", "ct-upload3m.iso", file);
			const volume = (await driver.volumes("neo-iso")).find(
				(v) => v.name === "ct-upload3m.iso",
			);
			expect(volume).toMatchObject({ format: "raw", capacityBytes: 3145728 });
			await driver.downloadVolume("neo-iso", "ct-upload3m.iso", back);
			const sums = run(["sha256sum", file, back], "neo").out.split("\n");
			expect(sums[0]?.split(" ")[0]).toBe(sums[1]?.split(" ")[0]);
		} finally {
			run(["rm", "-f", file, back], "neo");
			removeContractLeftovers();
		}
	}, 120_000);

	test("a new qcow2 disk is thin: a 20 GiB disk does not take 20 GiB (--prealloc-metadata would)", async () => {
		const driver = createRealVm({ exec: dockerExec });
		try {
			await driver.createVolume(
				"neo-vms",
				"ct-thin.qcow2",
				20 * 2 ** 30,
				"qcow2",
			);
			const volume = (await driver.volumes("neo-vms")).find(
				(v) => v.name === "ct-thin.qcow2",
			);
			expect(volume?.capacityBytes).toBe(20 * 2 ** 30);
			expect(volume?.allocationBytes).toBeLessThan(64 * 2 ** 20);
			const check = run([
				"qemu-img",
				"check",
				"-f",
				"qcow2",
				"/var/lib/libvirt/images/neo-vms/ct-thin.qcow2",
			]);
			expect(check.status, check.out + check.err).toBe(0);
		} finally {
			removeContractLeftovers();
		}
	}, 120_000);

	test("domcontrol says ok for a machine without a job, which is what the wait after a slow snapshot command asks for", async () => {
		const fixture = await realFixture();
		const n = "ct-ctl-1";
		await fixture.scratch(n, { running: true });
		try {
			const idle = rootVirsh(["domcontrol", "--domain", n]);
			expect(idle.status, idle.out).toBe(0);
			expect(idle.out).toMatch(/^ok\b/m);
		} finally {
			removeContractLeftovers();
		}
	}, 120_000);

	test("blockresize of a running scratch machine grows and a smaller size is refused by neod", async () => {
		const fixture = await realFixture();
		const n = "ct-blk-1";
		await fixture.scratch(n, { running: true });
		const size = (device: string) =>
			Number(
				/^Capacity:\s+(\d+)/m.exec(
					rootVirsh(["domblkinfo", "--domain", n, "--device", device]).out,
				)?.[1],
			);
		try {
			const before = size("vda");
			await fixture.driver.expandDisk(n, "vda", before + 64 * 2 ** 20);
			expect(size("vda")).toBe(before + 64 * 2 ** 20);
			// libvirt itself would accept the shrink; neo must not even ask.
			await expect(
				fixture.driver.expandDisk(n, "vda", before),
			).rejects.toMatchObject({ code: "INVALID" });
			expect(size("vda")).toBe(before + 64 * 2 ** 20);
		} finally {
			removeContractLeftovers();
		}
	}, 120_000);

	test("backupDisk of a running machine writes a standalone qcow2 into the pool and leaves the machine's disks and state alone", async () => {
		const fixture = await realFixture();
		const n = "ct-bak-run";
		const id = "bak0run00001";
		const copy = "/tmp/ct-bak-run.qcow2";
		await fixture.scratch(n, { running: true });
		const blocks = () =>
			rootVirsh(["domblklist", "--domain", n, "--details"]).out;
		const before = blocks();
		const progress: number[] = [];
		try {
			const result = await fixture.driver.backupDisk(n, "vda", {
				id,
				quiesce: true,
				scratchDir: "/var/lib/libvirt/images/neo-vms",
				onProgress: (p) => progress.push(p),
			});
			expect(result).toMatchObject({
				file: `/var/lib/libvirt/images/neo-vms/neo-backup-${id}-vda.qcow2`,
				format: "qcow2",
			});
			expect(result.bytes).toBeGreaterThan(0);
			expect(progress.at(-1)).toBe(100);
			// The way a job moves it out, then looks at the copy as the neo user (a standalone image: no backing file).
			await fixture.driver.downloadVolume(
				"neo-vms",
				`neo-backup-${id}-vda.qcow2`,
				copy,
			);
			const info = run(
				["qemu-img", "info", "--output=json", "-f", "qcow2", copy],
				"neo",
			);
			expect(info.status, info.err).toBe(0);
			expect(JSON.parse(info.out)).toMatchObject({ format: "qcow2" });
			expect(JSON.parse(info.out)["backing-filename"]).toBeUndefined();
			await fixture.driver.deleteVolume(
				"neo-vms",
				`neo-backup-${id}-vda.qcow2`,
			);
			// Nothing of the machine changed: same disks and files, still running, no job left.
			expect(blocks()).toBe(before);
			expect((await fixture.driver.get(n))?.state).toBe("running");
			expect(rootVirsh(["domjobinfo", "--domain", n]).out).toMatch(
				/Job type:\s+None/,
			);
			expect(
				(await fixture.driver.volumes("neo-vms")).some((v) =>
					v.name.startsWith("neo-backup-"),
				),
			).toBe(false);
		} finally {
			run(["rm", "-f", copy]);
			removeContractLeftovers();
		}
	}, 300_000);

	test("external snapshots of a machine with a CD: reverts twice in a row work, the CD stays and gets no overlay, a non-leaf delete is CONFLICT (L9)", async () => {
		const fixture = await realFixture();
		const n = "ct-ext-cd-1";
		const iso = "ct-ext-cd-1.iso";
		await fixture.scratch(n, { raw: true });
		const { driver } = fixture;
		const isoVolumes = () =>
			rootVirsh(["vol-list", "--pool", "neo-iso"]).out.split("\n").join(" ");
		try {
			await driver.createVolume("neo-iso", iso, 2 ** 20, "raw");
			await driver.setCdrom(n, null, { pool: "neo-iso", volume: iso });
			const input = { description: "", memory: false };
			await driver.createSnapshot(n, { ...input, snapshot: "a" });
			await driver.createSnapshot(n, { ...input, snapshot: "b" });
			// Two reverts back to back: the driver waits out the second the overlay names are made from.
			const started = Date.now();
			await driver.revertSnapshot(n, "a");
			await driver.revertSnapshot(n, "b");
			expect(Date.now() - started).toBeGreaterThanOrEqual(1100);
			const detail = await driver.get(n);
			expect(detail?.cdroms[0]?.image).toEqual({
				pool: "neo-iso",
				volume: iso,
			});
			expect(detail?.state).toBe("stopped");
			// No `<iso base>.<epoch>` next to the image: the CD was ejected for the revert.
			expect(isoVolumes()).not.toMatch(/ct-ext-cd-1\.\d{10}/);

			await driver.revertSnapshot(n, "a");
			// `a` is the current snapshot again and has a child: libvirt does not delete it.
			await expect(driver.deleteSnapshot(n, "a")).rejects.toMatchObject({
				code: "CONFLICT",
				message: expect.stringContaining("Delete the newer snapshots"),
			});
			await driver.deleteSnapshot(n, "b");
		} finally {
			rootVirsh([
				"snapshot-delete",
				"--domain",
				n,
				"--snapshotname",
				"b",
				"--metadata",
			]);
			rootVirsh([
				"snapshot-delete",
				"--domain",
				n,
				"--snapshotname",
				"a",
				"--metadata",
			]);
			removeContractLeftovers();
		}
	}, 300_000);

	test("define in place keeps snapshots metadata and the NVRAM file", async () => {
		const fixture = await realFixture();
		const n = "ct-inplace-1";
		await fixture.scratch(n, { running: true });
		const nvram = `/var/lib/libvirt/qemu/nvram/${n}_VARS.qcow2`;
		try {
			await fixture.driver.power(n, "forceOff");
			const stopped = Date.now() + 20_000;
			while ((await fixture.driver.get(n))?.state !== "stopped") {
				if (Date.now() > stopped) throw new Error("did not stop");
				await sleep(200);
			}
			expect(
				rootVirsh(["snapshot-create-as", "--domain", n, "--name", "s1"]).status,
			).toBe(0);
			const mtime = () => run(["stat", "-c", "%Y %s", nvram]).out.trim();
			const before = mtime();
			expect(before).toMatch(/^\d+ \d+$/);
			await fixture.driver.updateHardware(n, {
				bootOrder: ["network", "disk"],
			});
			await fixture.driver.updateHardware(n, { vcpus: 2, keymap: "de" });
			expect(
				rootVirsh(["snapshot-list", "--domain", n, "--name"]).out,
			).toContain("s1");
			expect(mtime()).toBe(before);
			const detail = await fixture.driver.get(n);
			expect(detail?.bootOrder).toEqual(["network", "disk"]);
			expect(detail?.keymap).toBe("de");
			expect(detail?.vcpus).toBe(2);
		} finally {
			rootVirsh([
				"snapshot-delete",
				"--domain",
				n,
				"--snapshotname",
				"s1",
				"--metadata",
			]);
			removeContractLeftovers();
		}
	}, 180_000);

	test("retire keeps the UEFI variables, the TPM state and the disks on the host, and the definition it gives back finds them again", async () => {
		const fixture = await realFixture();
		const n = "ct-retire-1";
		const nvram = `/var/lib/libvirt/qemu/nvram/${n}_VARS.qcow2`;
		let tpmDir = "";
		try {
			await fixture.scratch(n, { running: true, tpm: true });
			await fixture.driver.power(n, "forceOff");
			const stopped = Date.now() + 20_000;
			while ((await fixture.driver.get(n))?.state !== "stopped") {
				if (Date.now() > stopped) throw new Error("did not stop");
				await sleep(200);
			}
			const uuid = (await fixture.driver.get(n))?.id ?? "no-id";
			tpmDir = `/var/lib/libvirt/swtpm/${uuid}`;
			const disk = `/var/lib/libvirt/images/neo-vms/${n}-disk0.qcow2`;
			// what libvirt keeps next to the definition: file, size and time of every file of it
			const state = () =>
				[
					run(["stat", "-c", "%n %s %Y", nvram]).out.trim(),
					run([
						"sh",
						"-c",
						`find ${tpmDir} -type f -exec stat -c '%n %s %Y' {} +`,
					])
						.out.trim()
						.split("\n")
						.sort()
						.join("\n"),
					run(["stat", "-c", "%n %s %Y", disk]).out.trim(),
				].join("\n");
			const before = state();
			// all three exist, or this test would pass for nothing
			expect(before).toContain(`${n}_VARS.qcow2`);
			expect(before).toContain(tpmDir);
			expect(before).toContain(`${n}-disk0.qcow2`);

			const { xml } = await fixture.driver.retire(n);
			expect(await fixture.driver.get(n)).toBeNull();
			expect(rootVirsh(["dominfo", n]).status).not.toBe(0);
			expect(state()).toBe(before);

			await fixture.driver.defineXml(xml, "create");
			expect(state()).toBe(before);
			const again = await fixture.driver.get(n);
			expect(again).toMatchObject({ id: uuid, tpm: true, state: "stopped" });
		} finally {
			removeContractLeftovers();
			// a machine that was left retired has no definition for the cleanup to undefine: its kept files go by name
			run(["rm", "-f", nvram]);
			if (tpmDir) run(["rm", "-rf", tpmDir]);
		}
	}, 240_000);

	test("a running machine gets a virtio disk and a CD while it runs, and waits for a restart for the rest", async () => {
		const fixture = await realFixture();
		const n = "ct-live-1";
		const iso = "ct-live-1.iso";
		await fixture.scratch(n);
		const { driver } = fixture;
		try {
			await driver.createVolume("neo-iso", iso, 2 ** 20, "raw");
			// A drive to start with (stopped), then the live insert and eject.
			await driver.setCdrom(n, null, { pool: "neo-iso", volume: iso });
			await driver.power(n, "start");
			const up = Date.now() + 30_000;
			while ((await driver.get(n))?.state !== "running") {
				if (Date.now() > up) throw new Error("did not start");
				await sleep(200);
			}
			const drive = (await driver.get(n))?.cdroms[0]?.target ?? "";
			await driver.setCdrom(n, drive, null);
			expect((await driver.get(n))?.cdroms[0]?.image).toBeNull();
			await driver.setCdrom(n, drive, { pool: "neo-iso", volume: iso });
			expect((await driver.get(n))?.cdroms[0]?.image?.volume).toBe(iso);
			expect(await driver.addDisk(n, 32 * 2 ** 20, "virtio")).toBe("vdb");
			expect((await driver.get(n))?.disks.map((d) => d.target)).toEqual([
				"vda",
				"vdb",
			]);
			await expect(
				driver.addDisk(n, 32 * 2 ** 20, "sata"),
			).rejects.toMatchObject({
				code: "CONFLICT",
			});
			const result = await driver.updateHardware(n, {
				bootOrder: ["cdrom", "disk"],
				video: "vga",
				keymap: "fr",
			});
			expect(result.pendingRestart.sort()).toEqual([
				"bootOrder",
				"keymap",
				"video",
			]);
			expect((await driver.get(n))?.pendingRestart.sort()).toEqual([
				"bootOrder",
				"keymap",
				"video",
			]);
			// After a stop and start nothing waits any more.
			await driver.power(n, "forceOff");
			while ((await driver.get(n))?.state !== "stopped") await sleep(200);
			await driver.power(n, "start");
			while ((await driver.get(n))?.state !== "running") await sleep(200);
			expect((await driver.get(n))?.pendingRestart).toEqual([]);
		} finally {
			removeContractLeftovers();
		}
	}, 240_000);

	test("the clipboard switch: the channel arrives with the next start, a live snapshot is judged on the running machine, and off lifts it", async () => {
		const fixture = await realFixture();
		const n = "ct-clip-1";
		await fixture.scratch(n, { running: true });
		const { driver } = fixture;
		const restart = async () => {
			await driver.power(n, "forceOff");
			while ((await driver.get(n))?.state !== "stopped") await sleep(200);
			await driver.power(n, "start");
			const up = Date.now() + 60_000;
			while ((await driver.get(n))?.state !== "running") {
				if (Date.now() > up) throw new Error("did not start");
				await sleep(200);
			}
		};
		try {
			expect((await driver.get(n))?.snapshots.live.allowed).toBe(true);
			expect(
				(await driver.updateHardware(n, { clipboard: true })).pendingRestart,
			).toEqual(["clipboard"]);
			// The running machine has no channel yet: memory snapshots stay possible until it restarts.
			expect((await driver.get(n))?.snapshots.live.allowed).toBe(true);
			await restart();
			const withChannel = await driver.get(n);
			expect(withChannel?.clipboard).toBe(true);
			expect(withChannel?.pendingRestart).toEqual([]);
			expect(withChannel?.snapshots.live.allowed).toBe(false);
			expect(withChannel?.snapshots.live.reason).toContain(
				"Share clipboard with the console",
			);
			expect(
				(await driver.updateHardware(n, { clipboard: false })).pendingRestart,
			).toEqual(["clipboard"]);
			// Still judged on the live XML.
			expect((await driver.get(n))?.snapshots.live.allowed).toBe(false);
			await restart();
			const without = await driver.get(n);
			expect(without?.clipboard).toBe(false);
			expect(without?.pendingRestart).toEqual([]);
			expect(without?.snapshots.live.allowed).toBe(true);
		} finally {
			removeContractLeftovers();
		}
	}, 300_000);

	test("an offline and a live snapshot both include the NVRAM, and a revert goes back to either", async () => {
		const fixture = await realFixture();
		const n = "ct-snapnv-1";
		await fixture.scratch(n, { running: true });
		const { driver } = fixture;
		const nvram = `/var/lib/libvirt/qemu/nvram/${n}_VARS.qcow2`;
		try {
			const live = await driver.createSnapshot(n, {
				snapshot: "hot",
				description: "-x taken live",
				memory: true,
			});
			expect(live).toMatchObject({
				name: "hot",
				description: "-x taken live",
				state: "running",
				includesMemory: true,
				kind: "internal",
				current: true,
			});
			expect((await driver.get(n))?.snapshots).toMatchObject({
				strategy: "internal",
				live: { allowed: true, includesMemory: true },
			});
			await driver.power(n, "forceOff");
			while ((await driver.get(n))?.state !== "stopped") await sleep(200);
			const cold = await driver.createSnapshot(n, {
				snapshot: "cold",
				description: "",
				memory: false,
			});
			expect(cold).toMatchObject({
				state: "shutoff",
				includesMemory: false,
				parent: "hot",
			});
			// the machine's UEFI variables are part of both snapshots
			const listing = run(["qemu-img", "snapshot", "-l", nvram]).out;
			expect(listing).toContain("hot");
			expect(listing).toContain("cold");
			expect(
				(await driver.snapshots(n)).map((x) => [x.name, x.current]),
			).toEqual([
				["hot", false],
				["cold", true],
			]);
			// back to the live one: the machine runs again; back to the cold one: it is off
			await driver.revertSnapshot(n, "hot");
			while ((await driver.get(n))?.state !== "running") await sleep(200);
			await driver.revertSnapshot(n, "cold");
			expect((await driver.get(n))?.state).toBe("stopped");
			// deleting the parent re-parents the child
			await driver.deleteSnapshot(n, "hot");
			expect(
				(await driver.snapshots(n)).map((x) => [x.name, x.parent]),
			).toEqual([["cold", null]]);
		} finally {
			removeContractLeftovers();
		}
	}, 300_000);

	test("domstats of a running scratch machine yields a cpu % over two samples, and a stopped one has no numbers to show", async () => {
		const fixture = await realFixture();
		const n = "ct-stats-1";
		await fixture.scratch(n, { running: true });
		const { driver } = fixture;
		try {
			const first = (await driver.stats()).find((x) => x.name === n);
			expect(first).toMatchObject({ vcpus: 1, state: 1 });
			expect(first?.uuid).toMatch(/^[0-9a-f-]{36}$/);
			await sleep(3000);
			const second = (await driver.stats()).find((x) => x.name === n);
			if (!first || !second)
				throw new Error("no stats for the scratch machine");
			const point = pointBetween(first, second);
			expect(point?.cpuPercent).toBeGreaterThan(0);
			expect(point?.cpuPercent).toBeLessThanOrEqual(100);
			// the guest has no balloon driver: no memory figure, not a made-up one
			expect(point?.memoryUsedMiB ?? null).toBeNull();
			await driver.power(n, "forceOff");
			while ((await driver.get(n))?.state !== "stopped") await sleep(200);
			expect((await driver.stats()).find((x) => x.name === n)?.state).toBe(5);
			expect(await driver.addresses(n)).toBeNull();
		} finally {
			removeContractLeftovers();
		}
	}, 180_000);

	test("addresses finds a machine by its adapter's MAC in the neighbour table (arp) and says no agent is connected", async () => {
		const fixture = await realFixture();
		const n = "ct-addr-1";
		await fixture.scratch(n, { running: true });
		const { driver } = fixture;
		const mac = (await driver.get(n))?.nics[0]?.mac ?? "";
		try {
			expect(await driver.addresses(n)).toBeNull();
			expect(await driver.agentInfo(n)).toBeNull();
			// A neighbour of another adapter is not ours.
			run([
				"ip",
				"neigh",
				"replace",
				"192.168.122.89",
				"lladdr",
				"52:54:00:99:99:99",
				"dev",
				"virbr0",
				"nud",
				"reachable",
			]);
			expect(await driver.addresses(n)).toBeNull();
			run([
				"ip",
				"neigh",
				"replace",
				"192.168.122.88",
				"lladdr",
				mac,
				"dev",
				"virbr0",
				"nud",
				"reachable",
			]);
			expect(await driver.addresses(n)).toEqual({
				ip: "192.168.122.88",
				source: "arp",
			});
		} finally {
			run(["ip", "neigh", "del", "192.168.122.88", "dev", "virbr0"]);
			run(["ip", "neigh", "del", "192.168.122.89", "dev", "virbr0"]);
			removeContractLeftovers();
		}
	}, 120_000);

	test("the event stream resyncs after systemctl restart libvirtd", async () => {
		const driver = createRealVm({ exec: dockerExec, spawn: dockerSpawn });
		const events: VmEvent[] = [];
		const unsubscribe = driver.watch((e) => events.push(e));
		try {
			await sleep(3000);
			expect(run(["systemctl", "restart", "libvirtd"]).status).toBe(0);
			const deadline = Date.now() + 60_000;
			while (!events.some((e) => e.type === "resync")) {
				if (Date.now() > deadline)
					throw new Error("no resync after the restart");
				await sleep(500);
			}
			// The respawned stream sees lifecycle events again.
			await sleep(3000);
			const name = "ct-resync-1";
			rootVirsh(["define", "--file", "/dev/stdin"], tinyDomain(name));
			rootVirsh(["start", "--domain", name]);
			const lifecycle = Date.now() + 30_000;
			while (!events.some((e) => e.type === "domain" && e.name === name)) {
				if (Date.now() > lifecycle)
					throw new Error("no lifecycle event after the resync");
				await sleep(300);
			}
		} finally {
			unsubscribe();
			removeContractLeftovers();
		}
	}, 180_000);

	test("a MachineService over the real driver sees a start done outside neod within 5 s", async () => {
		const fixture = await realFixture();
		const name = "ct-recon-1";
		await fixture.scratch(name);
		const service = new MachineService({
			driver: fixture.driver,
			db: openDb(":memory:"),
			clock: Date.now,
			guard: permissiveGuard,
			pollMs: 60_000,
		});
		try {
			await service.start();
			expect(service.list().find((m) => m.name === name)?.state).toBe(
				"stopped",
			);
			rootVirsh(["start", "--domain", name]);
			const started = Date.now();
			while (service.list().find((m) => m.name === name)?.state !== "running") {
				if (Date.now() - started > 5000)
					throw new Error("the service did not notice the start in 5 s");
				await sleep(100);
			}
		} finally {
			await service.stop();
			removeContractLeftovers();
			stopEventProcesses();
		}
	}, 120_000);

	// What the stream route relies on, measured by root inside the target (the neo user cannot open the pool files).
	const POOL = "/var/lib/libvirt/images/neo-vms";
	const rootSha = (file: string) =>
		run(["sha256sum", file]).out.split(/\s+/)[0] ?? "";
	const streamSha = async (
		driver: ReturnType<typeof createRealVm>,
		volume: string,
	) => {
		const read = await driver.readVolume("neo-vms", volume);
		const hash = createHash("sha256");
		let bytes = 0;
		for await (const chunk of read.stream) {
			hash.update(chunk as Buffer);
			bytes += (chunk as Buffer).length;
		}
		return { sha: hash.digest("hex"), bytes, said: read.bytes };
	};

	test("readVolume delivers exactly the bytes of the pool file (hash and length), which the stream route relies on", async () => {
		const fixture = await realFixture();
		const name = "ct-vs-file";
		try {
			await fixture.scratch(name);
			const volume = `${name}-disk0.qcow2`;
			const { sha, bytes, said } = await streamSha(fixture.driver, volume);
			expect(sha).toBe(rootSha(`${POOL}/${volume}`));
			expect(bytes).toBe(said);
			expect(bytes).toBe(
				Number(run(["stat", "-c", "%s", `${POOL}/${volume}`]).out.trim()),
			);
		} finally {
			removeContractLeftovers();
		}
	}, 120_000);

	test("backup snapshot: the frozen base reads the same bytes root sees, and the base is a clean qcow2 after the merge", async () => {
		const fixture = await realFixture();
		const driver = fixture.driver;
		const name = "ct-bk-root";
		const id = "bkroot000001";
		try {
			await fixture.scratch(name, { running: true });
			const base = `${name}-disk0.qcow2`;
			const made = await driver.beginBackupSnapshot(name, id, ["vda"]);
			expect(made.disks[0]?.base).toBe(base);
			const { sha } = await streamSha(driver, base);
			expect(sha).toBe(rootSha(`${POOL}/${base}`));
			expect(await driver.endBackupSnapshot(name, id)).toBe("merged");
			const check = run(["qemu-img", "check", "-U", `${POOL}/${base}`]);
			expect(check.status).toBe(0);
			expect(run(["ls", POOL]).out).not.toContain(".neo-bk-");
		} finally {
			removeContractLeftovers();
		}
	}, 240_000);

	test("backup snapshot: a merge that somebody else finished between the look and the call is seen on the machine", async () => {
		const fixture = await realFixture();
		const name = "ct-bk-twice";
		/** What the two merges said: the other one first, then the driver's own. */
		const said: { code: number; stderr: string }[] = [];
		const driver = createRealVm({
			exec: async (file, args, opts) => {
				if (!args.includes("blockcommit")) return dockerExec(file, args, opts);
				said.push(await dockerExec(file, args, opts));
				const own = await dockerExec(file, args, opts);
				said.push(own);
				return own;
			},
			spawn: dockerSpawn,
		});
		try {
			await fixture.scratch(name, { running: true });
			const base = `${name}-disk0.qcow2`;
			await driver.beginBackupSnapshot(name, "bktwice00001", ["vda"]);
			expect(
				await driver.endBackupSnapshot(name, "bktwice00001", ["vda"]),
				JSON.stringify(said),
			).toBe("part");
			expect(said.map((s) => s.code === 0)).toEqual([true, false]);
			const live = rootVirsh(["dumpxml", "--domain", name]).out;
			expect(live).toContain(`${POOL}/${base}`);
			expect(live).not.toContain(".neo-bk-");
		} finally {
			removeContractLeftovers();
		}
	}, 240_000);
});

/** A bare domain without disks: enough for lifecycle events. */
function tinyDomain(name: string): string {
	return `<domain type='qemu'><name>${name}</name><memory unit='MiB'>64</memory><vcpu>1</vcpu><os><type arch='aarch64' machine='virt'>hvm</type></os><features><gic version='3'/></features><cpu mode='custom' match='exact'><model>max</model></cpu></domain>`;
}
