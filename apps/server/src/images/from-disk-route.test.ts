import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ImageFromDiskPlan, JobView } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { type AppRig, appRig, fakeTools } from "../../test/image-rig.js";
import { qcow2 } from "../../test/made-images.js";
import { createImageFromDiskJob } from "../jobs/kinds/image-from-disk.js";
import type { JobImpl } from "../jobs/service.js";

let rig: AppRig;
/** What the disk that is copied out holds. */
let disk: Buffer;
let convertedAs: string | undefined;
let whileCopying: () => Promise<void>;
let uploadFails = false;
/** The definition says that the disk is raw. */
let raw = false;

beforeEach(async () => {
	disk = qcow2();
	convertedAs = undefined;
	uploadFails = false;
	whileCopying = async () => {};
	raw = false;
	rig = await appRig({
		vm: (vm) => ({
			downloadVolume: async (_pool, _name, file) => {
				writeFileSync(file, disk);
				await whileCopying();
			},
			convertImage: async (src, dst, format, onProgress, opts) => {
				convertedAs = `${opts?.sourceFormat} to ${format}`;
				await vm.convertImage(src, dst, format, onProgress, opts);
			},
			uploadVolume: async (pool, name, file) => {
				if (uploadFails) throw new Error("the pool is full");
				await vm.uploadVolume(pool, name, file);
			},
			get: async (name) => {
				const detail = await vm.get(name);
				if (raw) for (const d of detail?.disks ?? []) d.format = "raw";
				return detail;
			},
		}),
		jobs: ({ ran }) => [
			createImageFromDiskJob({
				runTool: fakeTools(ran),
			}) as unknown as JobImpl<never>,
		],
	});
	await rig.create({ name: "base-vm" });
});
afterEach(() => rig.close());

const make = async (over: Record<string, unknown> = {}): Promise<JobView> => {
	const { jobId } = await rig.call<{ jobId: string }>("iso.fromDisk", {
		machine: "base-vm",
		target: "vda",
		name: "base.qcow2",
		...over,
	});
	return rig.ended(jobId);
};
const staging = () =>
	existsSync(join(rig.dir, "staging"))
		? readdirSync(join(rig.dir, "staging"))
		: [];

describe("an image from a machine's disk", () => {
	test("is a compressed QCOW2 file in the library that says which machine it came from; the machine stays as it was", async () => {
		const before = await rig.host.vm.dumpXml("base-vm");
		const view = await make();
		expect(view, view.message).toMatchObject({ state: "succeeded" });
		expect(convertedAs).toBe("qcow2 to qcow2-compressed");
		expect(await rig.image("base.qcow2")).toMatchObject({
			checked: true,
			format: "qcow2",
			virtualBytes: 8 * 2 ** 30,
			origin: { kind: "machine", ref: "base-vm" },
		});
		expect(await rig.host.vm.dumpXml("base-vm")).toBe(before);
		expect(staging()).toEqual([]);
	});

	test("the server says what will be in it and what to run before: before it starts, with the answer, and with the job", async () => {
		const plan = await rig.query<ImageFromDiskPlan>("iso.fromDiskPlan", {
			machine: "base-vm",
		});
		expect(plan.contains).toMatch(/users.*passwords.*keys.*tokens/);
		expect(plan.prepare?.command).toBe(
			"sudo cloud-init clean --logs --machine-id",
		);
		const started = await rig.call<{ jobId: string; plan: ImageFromDiskPlan }>(
			"iso.fromDisk",
			{ machine: "base-vm", target: "vda", name: "base.qcow2" },
		);
		expect(started.plan).toEqual(plan);
		const view = await rig.ended(started.jobId);
		expect(view.result).toMatchObject({ contains: plan.contains });
		expect(
			rig.jobs.logLines(started.jobId, 0, 100, true).lines.join("\n"),
		).toContain(plan.contains);
	});

	test("a machine made from it names it as its source", async () => {
		await make();
		const image = { pool: "neo-iso", volume: "base.qcow2" };
		const view = await rig.create({
			name: "vm-two",
			source: { kind: "import", image },
		});
		expect(view, view.message).toMatchObject({ state: "succeeded" });
		await expect
			.poll(async () => (await rig.image("base.qcow2"))?.usedBy)
			.toEqual([{ machine: "vm-two", how: "source" }]);
	});

	test("a machine that runs is refused before a job exists; one that is started meanwhile leaves no image", async () => {
		await rig.host.vm.power("base-vm", "start");
		await expect(make()).rejects.toMatchObject({
			code: "CONFLICT",
			message: "Shut down base-vm before making an image of its disk",
		});
		expect(rig.jobs.list({ kind: "image.from-disk" })).toEqual([]);

		await rig.host.vm.power("base-vm", "forceOff");
		whileCopying = () => rig.host.vm.power("base-vm", "start");
		expect(await make()).toMatchObject({
			state: "failed",
			message: expect.stringContaining("was started while its disk was copied"),
		});
		expect(await rig.image("base.qcow2")).toBeUndefined();
		expect(staging()).toEqual([]);
	});

	test("the machine is held while its disk is read", async () => {
		let refusal: unknown;
		whileCopying = async () => {
			refusal = await rig
				.call("machines.power", {
					name: "base-vm",
					action: "start",
					opId: "11111111-2222-4333-8444-555555555555",
				})
				.catch((error: unknown) => error);
		};
		expect((await make()).state).toBe("succeeded");
		expect(refusal).toMatchObject({ code: "CONFLICT" });
	});

	test("a damaged disk is refused as one, with no advice about snapshots", async () => {
		disk = qcow2({ feature: 2n });
		const view = await make();
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(/marked as damaged/);
		expect(view.message).not.toMatch(/snapshot/);
	});

	test("a disk that is only what changed since a snapshot is refused, and nothing is converted", async () => {
		disk = qcow2({ backing: "/var/lib/libvirt/images/neo-vms/base.qcow2" });
		const before = rig.ran.length;
		expect(await make()).toMatchObject({
			state: "failed",
			message: expect.stringMatching(
				/needs a backing file.*external snapshots/,
			),
		});
		expect(convertedAs).toBeUndefined();
		expect(rig.ran.length).toBe(before);
		expect(await rig.image("base.qcow2")).toBeUndefined();
	});

	test("a name that is taken, no QCOW2 name, an unknown disk, a further field", async () => {
		await make();
		await expect(make()).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(make({ name: "base.raw" })).rejects.toThrow(/\.qcow2/);
		await expect(
			make({ target: "vdz", name: "b.qcow2" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(make({ volume: "../../etc/passwd" })).rejects.toThrow(
			/Unrecognized key/,
		);
	});

	test("an upload to the library that fails takes the half image away again", async () => {
		uploadFails = true;
		expect(await make()).toMatchObject({
			state: "failed",
			message: "the pool is full",
		});
		expect(await rig.image("base.qcow2")).toBeUndefined();
		expect(staging()).toEqual([]);
	});
});

describe("a raw disk whose guest wrote a QCOW2 header into it", () => {
	test("stays raw: nobody looks at its content to learn the format", async () => {
		disk = qcow2({ backing: "/etc/passwd" });
		raw = true;
		const view = await make();
		expect(view, view.message).toMatchObject({ state: "succeeded" });
		expect(convertedAs).toBe("raw to qcow2-compressed");
		expect(rig.ran.filter((c) => c[1] === "info").at(-1)).toEqual(
			expect.arrayContaining(["-f", "raw"]),
		);
	});
});
