import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { vmBackupFolderJob } from "./vm-backup-folder.js";

let root: string;
beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "neo-folderjob-")));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const mode = (path: string) => statSync(path).mode & 0o777;

function run(params: Record<string, unknown>) {
	const steps: string[] = [];
	const ctx = {
		params: vmBackupFolderJob.params.parse(params),
		signal: new AbortController().signal,
		step: (i: number, s: string) => steps.push(`${i}:${s}`),
		progress: () => {},
		log: () => {},
	};
	return {
		steps,
		result: vmBackupFolderJob.run(
			ctx as unknown as Parameters<typeof vmBackupFolderJob.run>[0],
		),
	};
}

describe("vm.backup.folder job", () => {
	test("makes every level 0700 and is allowed to write exactly the share folder", async () => {
		const params = { root, rel: "neo-backups/vms/win-6f1d1c52" };
		expect(vmBackupFolderJob.readWritePaths?.(params)).toEqual([root]);
		const { result, steps } = run(params);
		expect(await result).toEqual({ rel: params.rel });
		for (const level of [
			"neo-backups",
			"neo-backups/vms",
			"neo-backups/vms/win-6f1d1c52",
		])
			expect(mode(join(root, level)), level).toBe(0o700);
		expect(steps).toEqual(["0:running", "0:done"]);
	});

	test("a level that is there stays as it is (mode and content)", async () => {
		mkdirSync(join(root, "keep"), { mode: 0o755 });
		chmodSync(join(root, "keep"), 0o755);
		await run({ root, rel: "keep/machine" }).result;
		expect(mode(join(root, "keep"))).toBe(0o755);
		expect(mode(join(root, "keep/machine"))).toBe(0o700);
		// again: nothing to do, no error
		await run({ root, rel: "keep/machine" }).result;
	});

	test("a write error other than 'exists' fails the job", async () => {
		chmodSync(root, 0o500);
		try {
			if (process.getuid?.() === 0) return;
			await expect(run({ root, rel: "a" }).result).rejects.toThrow(/EACCES/);
		} finally {
			chmodSync(root, 0o700);
		}
	});

	test("parameters that could leave the share are refused", () => {
		for (const rel of ["", "..", "a/../b", "/abs", "a//b", "a/./b"])
			expect(
				() => vmBackupFolderJob.params.parse({ root, rel }),
				rel,
			).toThrow();
		expect(() =>
			vmBackupFolderJob.params.parse({ root: "relative", rel: "a" }),
		).toThrow();
	});
});
