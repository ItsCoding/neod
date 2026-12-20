import { describe, expect, it } from "vitest";
import { JOB_KINDS } from "./index.js";

describe("the job kinds of the product", () => {
	it("hold the backup and restore of other servers (a kind the registry lacks cannot start)", () => {
		const kinds = JOB_KINDS.map((job) => job.kind);
		expect(kinds).toContain("server.backup");
		expect(kinds).toContain("server.restore");
		expect(new Set(kinds).size).toBe(kinds.length);
	});
});
