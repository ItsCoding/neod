import { describe, expect, it } from "vitest";
import {
	type NfsAvailability,
	nfsSkipReasonFor,
} from "../integration-real/nfs-server";

const ok: NfsAvailability = { client: true, server: "kernel", reason: null };
const noServer: NfsAvailability = {
	client: true,
	server: null,
	reason: "the Docker kernel has no NFS server (nfsd)",
};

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
