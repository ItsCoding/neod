import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { createRealActivity } from "./activity.js";

test("the NFS tables are this process's own mountstats and mountinfo", async () => {
	const root = mkdtempSync(join(tmpdir(), "neo-nfs-tables-"));
	try {
		mkdirSync(join(root, "proc", "self"), { recursive: true });
		writeFileSync(join(root, "proc", "self", "mountstats"), "stats\n");
		writeFileSync(join(root, "proc", "self", "mountinfo"), "info\n");
		expect(await createRealActivity({ root }).nfsTables()).toEqual({
			mountstats: "stats\n",
			mountinfo: "info\n",
		});
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
