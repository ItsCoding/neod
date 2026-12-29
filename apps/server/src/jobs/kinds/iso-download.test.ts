import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMockVm, type HostDrivers, type VmDriver } from "@neo/host";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { DownloadError, type fetchToFile } from "../../iso/download.js";
import { createIsoDownloadJob, isoDownloadJob } from "./iso-download.js";

const JOB = "abcdefghijkl";
let dir: string;
let vm: VmDriver;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-isodl-"));
	vm = createMockVm();
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

type Fetch = typeof fetchToFile;
const staged = () => join(dir, `dl-${JOB}.part`);
/** A fetch that writes `size` bytes to the staging file. */
const writes =
	(size: number, sha256 = "a".repeat(64)): Fetch =>
	async (_url, file, opts) => {
		writeFileSync(file, Buffer.alloc(size, 1));
		opts.onProgress(size, size);
		return { bytes: size, sha256, lastModified: null };
	};

const params = (over: Record<string, unknown> = {}) => ({
	url: "https://example.org/linux.iso",
	name: "linux.iso",
	allowLan: false,
	dir,
	maxBytes: 1_000_000,
	...over,
});

function run(
	fetch: Fetch,
	p: Record<string, unknown> = params(),
	driver: VmDriver = vm,
) {
	const job = createIsoDownloadJob({ fetch });
	const steps: string[] = [];
	const progress: Array<[number | null, string]> = [];
	const controller = new AbortController();
	const ctx = {
		id: JOB,
		params: job.params.parse(p),
		host: { vm: driver } as unknown as HostDrivers,
		signal: controller.signal,
		step: (i: number, s: string) => steps.push(`${i}:${s}`),
		progress: (percent: number | null, message: string) =>
			progress.push([percent, message]),
		log: () => {},
	};
	return {
		steps,
		progress,
		controller,
		result: job.run(ctx as unknown as Parameters<typeof job.run>[0]),
	};
}

describe("iso.download job", () => {
	test("is a download kind: it needs the network, so it is not offline (M-14)", () => {
		expect(isoDownloadJob.offline).not.toBe(true);
		expect(isoDownloadJob.kind).toBe("iso.download");
	});

	test("downloads into staging, makes a raw volume of that size, uploads it and removes the staging file", async () => {
		const { result, steps, progress } = run(writes(4096));
		expect(await result).toMatchObject({ name: "linux.iso", sizeBytes: 4096 });
		const volume = (await vm.volumes("neo-iso")).find(
			(v) => v.name === "linux.iso",
		);
		expect(volume).toMatchObject({ format: "raw", capacityBytes: 4096 });
		expect(existsSync(staged())).toBe(false);
		expect(steps).toEqual(["0:running", "0:done", "1:running", "1:done"]);
		expect(progress.some(([percent]) => percent === 100)).toBe(true);
	});

	test("passes the address, the limits and the checksum on to the download", async () => {
		let seen: Parameters<Fetch> | undefined;
		const fetch: Fetch = async (...args) => {
			seen = args;
			return writes(10)(...args);
		};
		await run(
			fetch,
			params({ sha256: "b".repeat(64), allowLan: true, maxBytes: 5000 }),
		).result;
		expect(String(seen?.[0])).toBe("https://example.org/linux.iso");
		expect(seen?.[1]).toBe(staged());
		expect(seen?.[2]).toMatchObject({
			allowLan: true,
			maxBytes: 5000,
			expected: { algo: "sha256", hex: "b".repeat(64) },
		});
	});

	test("a failed download leaves no volume and no staging file, and says why", async () => {
		const failing: Fetch = async (_u, file) => {
			writeFileSync(file, "partial");
			throw new DownloadError("Checksum mismatch: expected x, got y");
		};
		await expect(run(failing).result).rejects.toThrow("Checksum mismatch");
		expect(
			(await vm.volumes("neo-iso")).some((v) => v.name === "linux.iso"),
		).toBe(false);
		expect(existsSync(staged())).toBe(false);
	});

	test("a failing library copy deletes the volume it made", async () => {
		const failing: VmDriver = {
			...vm,
			volumes: vm.volumes.bind(vm),
			createVolume: vm.createVolume.bind(vm),
			deleteVolume: vm.deleteVolume.bind(vm),
			uploadVolume: async () => {
				throw new Error("virsh vol-upload failed");
			},
		};
		await expect(run(writes(2048), params(), failing).result).rejects.toThrow(
			"vol-upload",
		);
		expect(
			(await vm.volumes("neo-iso")).some((v) => v.name === "linux.iso"),
		).toBe(false);
		expect(existsSync(staged())).toBe(false);
	});

	test("a name that is taken while the file downloads is said in the same words", async () => {
		const name = "taken-meanwhile.iso";
		const fetch: Fetch = async (...args) => {
			await vm.createVolume("neo-iso", name, 10, "raw");
			return writes(10)(...args);
		};
		await expect(run(fetch, params({ name })).result).rejects.toThrow(
			`An image named ${name} already exists`,
		);
		expect((await vm.volumes("neo-iso")).some((v) => v.name === name)).toBe(
			true,
		);
	});

	test("an image of that name already in the library fails before anything is downloaded and is not touched", async () => {
		let fetched = false;
		const fetch: Fetch = async (...args) => {
			fetched = true;
			return writes(10)(...args);
		};
		await expect(
			run(fetch, params({ name: "virtio-win-0.1.266.iso" })).result,
		).rejects.toThrow(/already exists/);
		expect(fetched).toBe(false);
		expect(
			(await vm.volumes("neo-iso")).some(
				(v) => v.name === "virtio-win-0.1.266.iso",
			),
		).toBe(true);
	});

	test("a cancelled job stops the download and leaves nothing", async () => {
		const slow: Fetch = async (_u, file, opts) => {
			writeFileSync(file, "partial");
			const stopped = new Promise((_, reject) =>
				opts.signal.addEventListener("abort", () =>
					reject(new DownloadError("The download was cancelled")),
				),
			);
			// only now: the job is cancelled while the download runs, however slow the machine is
			controller.abort();
			await stopped;
			return { bytes: 0, sha256: "", lastModified: null };
		};
		const { result, controller } = run(slow);
		await expect(result).rejects.toThrow("cancelled");
		expect(existsSync(staged())).toBe(false);
		expect(
			(await vm.volumes("neo-iso")).some((v) => v.name === "linux.iso"),
		).toBe(false);
	});

	test("hostile parameters are refused when the job is read", () => {
		const job = createIsoDownloadJob();
		for (const bad of [
			params({ name: "../x.iso" }),
			params({ url: "ftp://example.org/x.iso" }),
			params({ dir: "/var/lib/neo/../../etc" }),
			params({ maxBytes: 0 }),
			params({ maxBytes: 2 ** 40 }),
			params({ sha256: "xyz" }),
		])
			expect(job.params.safeParse(bad).success, JSON.stringify(bad)).toBe(
				false,
			);
	});
});
