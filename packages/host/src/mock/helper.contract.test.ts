import { countDiskNodes, DiskScanResult } from "@neo/shared";
import { describe, expect, test } from "vitest";
import {
	runHelperAutoUpdateContract,
	runHelperContract,
	runHelperDiskContract,
	runHelperMountContract,
	runHelperPowerContract,
	runHelperProcContract,
} from "../contract/helper.contract.js";
import { createMockHelper, createMockHelperHandle } from "./helper.js";

runHelperContract(
	"mock",
	() => ({
		helper: createMockHelper(),
		knownDomain: "haos",
		unknownDomain: "nothing-here",
		knownVolume: "haos-disk0.qcow2",
		unknownVolume: "nothing.qcow2",
	}),
	() => createMockHelper({ running: false }),
);

runHelperAutoUpdateContract("mock", () => ({ helper: createMockHelper() }));

runHelperMountContract("mock", () => ({
	helper: createMockHelper(),
	name: "nas",
}));

test("a mock share can be made stalled and starts and stops like a real one", async () => {
	const helper = createMockHelperHandle({ now: () => 1234 });
	await helper.call("mount.write", {
		spec: {
			name: "nas",
			server: "nas.lan",
			export: "/x",
			version: "3",
			readOnly: false,
		},
	});
	await helper.call("mount.start", { name: "nas" });
	expect(await helper.call("mount.status", { name: "nas" })).toMatchObject({
		state: "mounted",
		since: 1234,
	});
	helper.setMountState("nas", "stalled", "The server is not answering");
	expect(await helper.call("mount.status", { name: "nas" })).toMatchObject({
		state: "stalled",
		message: "The server is not answering",
		freeBytes: null,
	});
	await helper.call("mount.stop", { name: "nas" });
	expect((await helper.call("mount.status", { name: "nas" })).state).toBe(
		"unmounted",
	);
});

test("a mock share that was written or started mounts on first use until it is disconnected", async () => {
	const helper = createMockHelperHandle({ now: () => 1234 });
	const status = () => helper.call("mount.status", { name: "nas" });
	await helper.call("mount.write", {
		spec: {
			name: "nas",
			server: "192.0.2.10",
			export: "/volume1/neo",
			version: "3",
			readOnly: false,
		},
	});
	expect(await status()).toMatchObject({ state: "unmounted", onDemand: true });
	await helper.call("mount.start", { name: "nas" });
	expect(await status()).not.toHaveProperty("onDemand");
	await helper.call("mount.stop", { name: "nas" });
	expect(await status()).not.toHaveProperty("onDemand");
});

test("a share of a server named silent. does not answer", async () => {
	const helper = createMockHelper();
	await helper.call("mount.write", {
		spec: {
			name: "nas",
			server: "silent.example.com",
			export: "/x",
			readOnly: false,
		},
	});
	await helper.call("mount.start", { name: "nas" });
	expect(await helper.call("mount.status", { name: "nas" })).toMatchObject({
		state: "stalled",
		freeBytes: null,
	});
});

test("the mock log is fixture text and the sizes are fixtures", async () => {
	const helper = createMockHelper();
	const log = await helper.call("qemu.log.tail", {
		domain: "haos",
		lines: 100,
	});
	expect(log.lines[0]).toContain("starting up libvirt");
	const info = await helper.call("qemu-img.info", {
		pool: "neo-vms",
		volume: "haos-disk0.qcow2",
	});
	expect(info.snapshots[0]?.name).toBe("before-docker");
});

runHelperDiskContract("mock", () => ({ helper: createMockHelper() }));

describe("the mock disk.scan", () => {
	const scan = (root: string, allowedNas: string[] = []) => ({
		root,
		maxMs: 60_000,
		allowedNas,
	});

	test("a slow mock scan (diskScanMs) reports progress on the way and still answers the whole tree", async () => {
		const seen: Array<{ bytes: number; entries: number; folder: string }> = [];
		const result = await createMockHelper({ diskScanMs: 60 }).call(
			"disk.scan",
			scan("/"),
			{ onProgress: (p) => seen.push(p) },
		);
		expect(seen.length).toBeGreaterThanOrEqual(3);
		for (let i = 1; i < seen.length; i++)
			expect(seen[i]?.bytes).toBeGreaterThan(seen[i - 1]?.bytes ?? 0);
		expect(seen.at(-1)?.bytes).toBeLessThan(result.total.disk);
		expect(seen[0]?.folder).toMatch(/^\//);
		expect(result.complete).toBe(true);
	});

	test("a stop during a slow mock scan ends it early with an incomplete tree", async () => {
		const controller = new AbortController();
		const run = createMockHelper({ diskScanMs: 5_000 }).call(
			"disk.scan",
			scan("/"),
			{ signal: controller.signal },
		);
		setTimeout(() => controller.abort(), 30);
		const started = Date.now();
		expect((await run).complete).toBe(false);
		expect(Date.now() - started).toBeLessThan(2_000);
	});

	test("without diskScanMs the scan is instant and reports nothing", async () => {
		const seen: unknown[] = [];
		await createMockHelper().call("disk.scan", scan("/"), {
			onProgress: (p) => seen.push(p),
		});
		expect(seen).toEqual([]);
	});

	test("scans the root file system and answers a valid, pruned tree with the folders the owners are matched against", async () => {
		const result = await createMockHelper().call("disk.scan", scan("/"));
		expect(DiskScanResult.safeParse(result).success).toBe(true);
		expect(result).toMatchObject({ root: "/", fsType: "ext4", complete: true });
		expect(countDiskNodes(result.tree)).toBeGreaterThan(10);
		const at = (path: string) => {
			let node = result.tree;
			for (const name of path.split("/").filter(Boolean)) {
				const next = node.children?.find((c) => c.name === name);
				if (!next) return undefined;
				node = next;
			}
			return node;
		};
		expect(at("/var/lib/docker")?.disk).toBeGreaterThan(0);
		expect(at("/var/lib/neo")?.disk).toBeGreaterThan(0);
		// /var/lib/libvirt is a file system of its own (the Activity mock lists it), so `/` does not hold it
		expect(at("/var/lib/libvirt")).toBeUndefined();
	});

	test("the machines' file system is scanned on its own, with the disk images of the three machines", async () => {
		const result = await createMockHelper().call(
			"disk.scan",
			scan("/var/lib/libvirt"),
		);
		expect(result).toMatchObject({ root: "/var/lib/libvirt", fsType: "xfs" });
		const vms = result.tree.children
			?.find((c) => c.name === "images")
			?.children?.find((c) => c.name === "neo-vms");
		expect(vms?.children?.map((c) => c.name)).toEqual([
			"win11-desktop-disk0.qcow2",
			"dev-debian-01-disk0.qcow2",
			"haos-disk0.qcow2",
		]);
	});

	test("a second box has file systems and folders of its own, and no network share", async () => {
		const box = createMockHelper({ secondBox: true });
		const theirs = await box.call("disk.scan", scan("/"));
		const mine = await createMockHelper().call("disk.scan", scan("/"));
		expect(DiskScanResult.safeParse(theirs).success).toBe(true);
		expect(theirs.total.disk).not.toBe(mine.total.disk);
		const names = (r: typeof mine) =>
			r.tree.children
				?.find((c) => c.name === "opt")
				?.children?.map((c) => c.name);
		expect(names(theirs)).toEqual(["box-only"]);
		expect(names(mine)).toEqual(["neo"]);
		expect((await box.call("disk.scan", scan("/srv/archive"))).root).toBe(
			"/srv/archive",
		);
		await expect(
			box.call("disk.scan", scan("/var/lib/libvirt")),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			box.call("disk.scan", scan("/mnt/neo/media", ["/mnt/neo/media"])),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("the same answer every time (the click dummy and the e2e specs depend on it)", async () => {
		const helper = createMockHelper();
		expect(await helper.call("disk.scan", scan("/"))).toEqual(
			await helper.call("disk.scan", scan("/")),
		);
	});

	test("a folder that is no mount point and a share that is not set up are INVALID", async () => {
		const helper = createMockHelper();
		await expect(
			helper.call("disk.scan", scan("/var/lib")),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			helper.call("disk.scan", scan("/mnt/neo/media", ["/mnt/neo/media"])),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("a share that is mounted is scanned only when it is listed, and its scan is the share's", async () => {
		const helper = createMockHelperHandle();
		const spec = {
			name: "media",
			server: "nas.lan",
			export: "/x",
			version: "3" as const,
			readOnly: false,
		};
		await helper.call("mount.write", { spec });
		await helper.call("mount.start", { name: "media" });
		await expect(
			helper.call("disk.scan", scan("/mnt/neo/media")),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		const result = await helper.call(
			"disk.scan",
			scan("/mnt/neo/media", ["/mnt/neo/media"]),
		);
		expect(result).toMatchObject({
			root: "/mnt/neo/media",
			fsType: "nfs",
			complete: true,
		});
		expect(DiskScanResult.safeParse(result).success).toBe(true);
	});

	test("a signal that is already aborted gives an incomplete tree", async () => {
		const controller = new AbortController();
		controller.abort();
		const result = await createMockHelper().call("disk.scan", scan("/"), {
			signal: controller.signal,
		});
		expect(result.complete).toBe(false);
	});
});
runHelperPowerContract("mock", () => ({ helper: createMockHelper() }));

// The mock of the step neod takes before it deletes a machine with its files: it copies, and removes nothing.
test("mock: keep leaves the staged and the live firmware state as they are and says where the copies are", async () => {
	const helper = createMockHelperHandle();
	const uuid = "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a77";
	const write = (step: "stage" | "commit" | "keep") =>
		helper.call("vm.firmware.write", {
			name: "vm",
			uuid,
			step,
			...(step === "stage" ? { nvram: "bmV3" } : {}),
		});
	await write("stage");
	expect(await write("keep")).toEqual({
		ok: true,
		kept: `/var/lib/libvirt/neo-firmware/${uuid}`,
	});
	await write("commit");
	expect(helper.firmware(uuid)).toMatchObject({ nvram: "bmV3" });
});
