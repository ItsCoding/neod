import { describe, expect, it, vi } from "vitest";
import {
	type NfsAvailability,
	nfsSkipReasonFor,
	startServerContainer,
} from "../integration-real/nfs-server";

const ok: NfsAvailability = { client: true, server: "kernel", reason: null };
const noServer: NfsAvailability = {
	client: true,
	server: null,
	reason: "the Docker kernel has no NFS server (nfsd)",
};

describe("startServerContainer", () => {
	const lines = (n: number) =>
		Array.from({ length: n }, (_, i) => `line ${i + 1}`).join("\n");

	it("starts once when the start works", () => {
		const up = vi.fn(() => ({ status: 0, output: "up" }));
		const remove = vi.fn();
		startServerContainer(up, remove, vi.fn());
		expect(up).toHaveBeenCalledTimes(1);
		expect(remove).not.toHaveBeenCalled();
	});

	it("shows the last lines of a failed start and starts again from a removed container", () => {
		const up = vi
			.fn()
			.mockReturnValueOnce({ status: 1, output: lines(100) })
			.mockReturnValue({ status: 0, output: "up" });
		const remove = vi.fn();
		const log = vi.fn();
		startServerContainer(up, remove, log);
		expect(remove).toHaveBeenCalledTimes(1);
		expect(up).toHaveBeenCalledTimes(2);
		const said = String(log.mock.calls[0]?.[0]);
		expect(said).toContain("up.sh failed (1)");
		expect(said).toContain("line 100");
		expect(said).not.toContain("line 1\n");
	});

	it("gives up after the second failed start, with its last lines", () => {
		const up = vi.fn(() => ({ status: null, output: "no space left" }));
		expect(() => startServerContainer(up, vi.fn(), vi.fn())).toThrow(
			/up\.sh failed \(timed out\)[\s\S]*no space left/,
		);
		expect(up).toHaveBeenCalledTimes(2);
	});
});

describe("nfsSkipReasonFor (NEO_REQUIRE_NFS)", () => {
	it("runs the NFS cases when the kernel can do NFS, required or not", () => {
		expect(nfsSkipReasonFor(ok, false)).toBeNull();
		expect(nfsSkipReasonFor(ok, true)).toBeNull();
	});

	it("skips with the reason when NFS is missing and not required (a developer's machine)", () => {
		expect(nfsSkipReasonFor(noServer, false)).toBe(noServer.reason);
	});

	it("fails instead of skipping when NFS is required (CI)", () => {
		expect(() => nfsSkipReasonFor(noServer, true)).toThrow(
			/NEO_REQUIRE_NFS.*no NFS server \(nfsd\)/,
		);
	});
});
