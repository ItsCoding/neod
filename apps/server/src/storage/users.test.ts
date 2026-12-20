import type { MountName } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { diskExportUser } from "./users.js";

const storage = { pathOf: (name: MountName) => `/mnt/neo/${name}` };
const jobs = (...dirs: Array<string | null>) => ({
	activeParams: () =>
		dirs.map((nasDir, i) => ({ id: `j${i}`, params: { nasDir } })),
});

describe("diskExportUser", () => {
	const share = "nas" as MountName;

	test("an export into the share or a folder of it is a reason", async () => {
		for (const dir of ["/mnt/neo/nas", "/mnt/neo/nas/exports/2026"])
			expect(await diskExportUser(jobs(dir), storage)(share)).toEqual([
				"a disk export is writing to it",
			]);
	});

	test("an export elsewhere, to the local folder, or into a share of a longer name is not", async () => {
		for (const dir of [
			null,
			"/mnt/neo/nas2",
			"/mnt/neo/nas2/x",
			"/mnt/neo",
			"/var/lib/neo/exports",
		])
			expect(await diskExportUser(jobs(dir), storage)(share)).toEqual([]);
	});

	test("no active export is no reason", async () => {
		expect(await diskExportUser(jobs(), storage)(share)).toEqual([]);
	});
});
