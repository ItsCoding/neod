import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { VmDriver } from "@neo/host";
import type { JobView, MachineDetail } from "@neo/shared";
import { afterEach, beforeEach, expect, test } from "vitest";
import { type AppRig, appRig } from "../../test/image-rig.js";
import { qcow2, vhdx, vmdk } from "../../test/made-images.js";

// What `pnpm dev` and the e2e specs run on: the jobs as they are, on the mock host, where no `qemu-img` is installed.

let rig: AppRig;
beforeEach(async () => {
	rig = await appRig({ hostTools: true });
});
afterEach(() => rig.close());

const ok = (view: JobView) =>
	expect(view, view.message).toMatchObject({ state: "succeeded" });

test.each([
	["a.qcow2", qcow2({ sizeBytes: 3 * 2 ** 30 })],
	["b.vmdk", vmdk()],
	["c.vhdx", vhdx()],
	["d.img", Buffer.alloc(2 ** 20)],
])("a machine can be made from %s", async (name, content) => {
	ok(await rig.upload(name, content));
	ok(
		await rig.create({
			diskGiB: 10,
			source: { kind: "import", image: { pool: "neo-iso", volume: name } },
		}),
	);
	const made = await rig.query<MachineDetail>("machines.get", {
		name: "vm-new",
	});
	expect(made.disks).toHaveLength(1);
});

test("an image can be made from a machine's disk, and a machine from that", async () => {
	ok(await rig.create({ name: "base" }));
	const image = await rig.call<{ jobId: string }>("iso.fromDisk", {
		machine: "base",
		target: "vda",
		name: "base.qcow2",
	});
	ok(await rig.ended(image.jobId));
	ok(
		await rig.create({
			name: "copy",
			source: {
				kind: "import",
				image: { pool: "neo-iso", volume: "base.qcow2" },
			},
		}),
	);
});

test("an image on a share that is a link becomes no machine and no disc", async () => {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "neo-share-")));
	let driver: VmDriver | undefined;
	const nas = await appRig({
		hostTools: true,
		vm: (vm) => {
			driver = vm;
			return {};
		},
	});
	const vm = driver as VmDriver;
	try {
		const share = join(base, "isos");
		mkdirSync(share);
		// a disk image like any other: only that it is a link gives it away
		writeFileSync(join(base, "private.img"), qcow2({ sizeBytes: 2 ** 30 }));
		writeFileSync(join(share, "plain.img"), qcow2({ sizeBytes: 2 ** 30 }));
		symlinkSync("../private.img", join(share, "x.img"));
		await vm.setNasPools([{ pool: "neo-nas", path: share }]);
		const make = (name: string, volume: string) =>
			nas.create({
				name,
				diskGiB: 10,
				source: { kind: "import", image: { pool: "neo-nas", volume } },
			});
		ok(await make("plain", "plain.img"));
		const refused = await make("linked", "x.img");
		expect(refused).toMatchObject({
			state: "failed",
			message: expect.stringContaining("x.img is a link"),
		});
		expect(await vm.get("linked")).toBeNull();
		await expect(
			vm.setCdrom("plain", null, { pool: "neo-nas", volume: "x.img" }),
		).rejects.toMatchObject({ code: "INVALID" });
	} finally {
		await nas.close();
		rmSync(base, { recursive: true, force: true });
	}
});
