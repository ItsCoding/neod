import { describe, expect, test } from "vitest";
import type { HostExec } from "../ports.js";
import { flushFileSystem, readableOnSameFs } from "./flush.js";

// `sync -f` on a readable folder of the pool's own file system, never a bare `sync`, and a box that does not confirm in time fails.

const POOL = "/var/lib/libvirt/images/neo-vms";
/** A tree: /var/lib/libvirt is a mount (device 2), the rest is device 1; the pool folder and its parent are not readable. */
const devices: Record<string, number> = {
	"/": 1,
	"/var": 1,
	"/var/lib": 1,
	"/var/lib/libvirt": 2,
	"/var/lib/libvirt/images": 2,
	[POOL]: 2,
};
const fs = (readable: string[]) => ({
	deviceOf: async (path: string) => {
		const d = devices[path];
		if (d === undefined) throw new Error("ENOENT");
		return d;
	},
	readable: async (path: string) => readable.includes(path),
});

function recorder(
	answer: () => Promise<{ code: number; stdout: string; stderr: string }>,
) {
	const calls: { file: string; args: string[] }[] = [];
	const exec: HostExec = (file, args) => {
		calls.push({ file, args });
		return answer();
	};
	return { exec, calls };
}

describe("which path is flushed", () => {
	test("the pool folder itself when it can be read", async () => {
		expect(await readableOnSameFs(POOL, fs([POOL]))).toBe(POOL);
	});

	test("the nearest readable folder above it on the same file system (the mount point)", async () => {
		expect(await readableOnSameFs(POOL, fs(["/var/lib/libvirt", "/"]))).toBe(
			"/var/lib/libvirt",
		);
	});

	test("never a folder of another file system: refused when none of its own can be read", async () => {
		await expect(
			readableOnSameFs(POOL, fs(["/var/lib", "/"])),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});
});

describe("sync -f", () => {
	test("runs `sync -f <path>` (never a bare sync) and passes on a clean exit", async () => {
		const r = recorder(async () => ({ code: 0, stdout: "", stderr: "" }));
		await flushFileSystem(POOL, 60_000, {
			exec: r.exec,
			...fs(["/var/lib/libvirt"]),
		});
		expect(r.calls).toEqual([
			{ file: "sync", args: ["-f", "/var/lib/libvirt"] },
		]);
	});

	test("a write error of the file system (non-zero exit) fails", async () => {
		const r = recorder(async () => ({
			code: 1,
			stdout: "",
			stderr: "sync: error syncing '/var/lib/libvirt': Input/output error\n",
		}));
		await expect(
			flushFileSystem(POOL, 60_000, {
				exec: r.exec,
				...fs(["/var/lib/libvirt"]),
			}),
		).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: expect.stringMatching(/Input\/output error/),
		});
	});

	test("a sync that does not end in time fails at the deadline and is not waited for", async () => {
		const r = recorder(() => new Promise(() => {}));
		const started = Date.now();
		await expect(
			flushFileSystem(POOL, 50, { exec: r.exec, ...fs([POOL]) }),
		).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: expect.stringMatching(/did not confirm within 1 minute/),
		});
		expect(Date.now() - started).toBeLessThan(2_000);
	});
});
