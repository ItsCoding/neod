import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMockVm, type HostDrivers, type VmDriver } from "@neo/host";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { isoUploadJob } from "./iso-upload.js";

const ID = "a".repeat(32);
let dir: string;
let file: string;
let vm: VmDriver;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-isojob-"));
	file = join(dir, `${ID}.part`);
	writeFileSync(file, Buffer.alloc(4096, 1));
	vm = createMockVm();
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

function run(params: Record<string, unknown>, driver: VmDriver = vm) {
	const steps: string[] = [];
	const ctx = {
		params: isoUploadJob.params.parse(params),
		host: { vm: driver } as unknown as HostDrivers,
		signal: new AbortController().signal,
		step: (i: number, s: string) => steps.push(`${i}:${s}`),
		progress: () => {},
		log: () => {},
	};
	return {
		steps,
		result: isoUploadJob.run(
			ctx as unknown as Parameters<typeof isoUploadJob.run>[0],
		),
	};
}

describe("iso.upload job", () => {
	test("copies the staging file into neo-iso as a raw volume and removes it", async () => {
		const { result, steps } = run({ uploadId: ID, name: "x.iso", file });
		expect(await result).toEqual({ name: "x.iso", sizeBytes: 4096 });
		const volume = (await vm.volumes("neo-iso")).find(
			(v) => v.name === "x.iso",
		);
		expect(volume).toMatchObject({ format: "raw", capacityBytes: 4096 });
		expect(existsSync(file)).toBe(false);
		expect(steps).toEqual(["0:running", "0:done", "1:running", "1:done"]);
	});

	test("a failing upload leaves no volume and no staging file", async () => {
		const failing: VmDriver = {
			...vm,
			volumes: vm.volumes.bind(vm),
			createVolume: vm.createVolume.bind(vm),
			deleteVolume: vm.deleteVolume.bind(vm),
			uploadVolume: async () => {
				throw new Error("virsh vol-upload failed");
			},
		};
		await expect(
			run({ uploadId: ID, name: "x.iso", file }, failing).result,
		).rejects.toThrow("vol-upload");
		expect((await vm.volumes("neo-iso")).some((v) => v.name === "x.iso")).toBe(
			false,
		);
		expect(existsSync(file)).toBe(false);
	});

	test("a clash on create does not delete the other volume", async () => {
		await expect(
			run({ uploadId: ID, name: "virtio-win-0.1.266.iso", file }).result,
		).rejects.toThrow("An image named virtio-win-0.1.266.iso already exists");
		expect(
			(await vm.volumes("neo-iso")).some(
				(v) => v.name === "virtio-win-0.1.266.iso",
			),
		).toBe(true);
	});

	test("a staging file of another upload is refused", async () => {
		await expect(
			run({ uploadId: "b".repeat(32), name: "x.iso", file }).result,
		).rejects.toThrow("does not belong");
	});

	test.each([
		{ name: "../x.iso" },
		{ name: "-x.iso" },
		{ file: "/var/lib/neo/uploads/../../../etc/shadow" },
		{ file: "relative.part" },
		{ uploadId: "../../x" },
		{ sha256: "xyz" },
	])("hostile parameters %j do not parse", (bad) => {
		expect(
			isoUploadJob.params.safeParse({
				uploadId: ID,
				name: "x.iso",
				file,
				...bad,
			}).success,
		).toBe(false);
	});
});
