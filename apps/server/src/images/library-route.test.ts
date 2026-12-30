import { readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { type AppRig, appRig } from "../../test/image-rig.js";
import { qcow2, vhdx, vmdk } from "../../test/made-images.js";
import { diskImage, machineOrigin } from "../db/schema.js";

const MIB = 2 ** 20;
let rig: AppRig;
beforeEach(async () => {
	rig = await appRig();
});
afterEach(() => rig.close());

const importOf = (volume: string) => ({
	source: { kind: "import", image: { pool: "neo-iso", volume } },
});

describe("disk images in the library", () => {
	test("an upload is checked, and the library says its format, its sizes and where it came from", async () => {
		const view = await rig.upload("appliance.img", qcow2());
		expect(view, view.message).toMatchObject({ state: "succeeded" });
		expect(await rig.image("appliance.img")).toMatchObject({
			kind: "disk-image",
			checked: true,
			format: "qcow2",
			compressed: false,
			fileBytes: 256 * 1024,
			virtualBytes: 64 * MIB,
			origin: { kind: "upload" },
			usedBy: [],
		});
	});

	test.each([
		["evil.qcow2", qcow2({ backing: "/etc/passwd" }), /backing file/],
		[
			"evil.vmdk",
			vmdk({ extents: ['RW 16384 FLAT "/etc/passwd" 0'] }),
			/other files/,
		],
		["evil.vhdx", vhdx({ hasParent: true }), /parent/],
		["evil.raw", qcow2(), /the content is QCOW2/],
	])(
		"%s that is not to be trusted never gets into the library",
		async (name, content, why) => {
			const view = await rig.upload(name, content);
			expect(view).toMatchObject({
				state: "failed",
				message: expect.stringMatching(why),
			});
			expect(await rig.image(name)).toBeUndefined();
			expect(readdirSync(join(rig.dir, "uploads"))).toEqual([]);
			expect(rig.db.select().from(diskImage).all()).toEqual([]);
		},
	);

	test("an ISO file is no disk image: nothing is said about it", async () => {
		await rig.upload("tool.iso", Buffer.alloc(4096, 1));
		const image = await rig.image("tool.iso");
		expect(image).toMatchObject({ kind: "installer" });
		expect(image).not.toHaveProperty("checked");
	});

	test("a compressed image says that it is checked when it is used", async () => {
		await rig.upload("haos.qcow2.xz", Buffer.alloc(4096, 1));
		const image = await rig.image("haos.qcow2.xz");
		expect(image).toMatchObject({
			checked: true,
			compressed: true,
			format: "qcow2",
			fileBytes: 4096,
		});
		expect(image).not.toHaveProperty("virtualBytes");
	});

	test("a file nobody looked at, or that is another one by now, is not checked", async () => {
		await rig.host.vm.createVolume("neo-iso", "old.qcow2", 4096, "raw");
		expect(await rig.image("old.qcow2")).toMatchObject({ checked: false });
		await rig.upload("mine.qcow2", qcow2());
		rig.db.update(diskImage).set({ seenMtime: 1 }).run();
		const image = await rig.image("mine.qcow2");
		expect(image).toMatchObject({ checked: false });
		expect(image).not.toHaveProperty("virtualBytes");
	});

	test("the machines made from an image are listed, and do not keep it from being deleted", async () => {
		await rig.upload("base.qcow2", qcow2());
		const view = await rig.create({
			...importOf("base.qcow2"),
			startAfter: true,
		});
		expect(view, view.message).toMatchObject({ state: "succeeded" });
		await rig.query("machines.list");
		await expect
			.poll(async () => (await rig.image("base.qcow2"))?.usedBy)
			.toEqual([{ machine: "vm-new", how: "source" }]);
		await rig.call("iso.delete", { name: "base.qcow2", pool: "neo-iso" });
		expect(await rig.image("base.qcow2")).toBeUndefined();
		expect(rig.db.select().from(diskImage).all()).toEqual([]);

		// another file of that name is not what the machine was made from
		rig.db.update(machineOrigin).set({ madeAt: 1 }).run();
		await rig.host.vm.createVolume("neo-iso", "base.qcow2", 4096, "raw");
		expect((await rig.image("base.qcow2"))?.usedBy).toEqual([]);
	});

	test("a machine from a checked image reserves what the image needs, not three times what its header says", async () => {
		await rig.upload("small.qcow2", qcow2({ sizeBytes: 10 * 1024 * MIB }));
		await rig.create(importOf("small.qcow2"));
		const job = rig.jobs.list({ kind: "machine.create" })[0];
		const params = rig.jobs.row(job?.id ?? "")?.params as {
			reserveBytes: number;
		};
		expect(params.reserveBytes).toBe(1024 * MIB);
	});
});
