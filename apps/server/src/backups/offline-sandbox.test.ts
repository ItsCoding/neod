import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { offlineInaccessiblePaths } from "../jobs/offline-paths.js";
import { SystemdRunner } from "../jobs/systemd-runner.js";
import { startRestore } from "./restore.js";
import { finished, makeRig, type Rig } from "./test-rig.js";

// The jobs that read images of unknown origin (`offline`) run in a unit that cannot see neo's database, its vault key or its
// uploads. Every restic step of a VM backup, a restore and a verify has to work there (review 5, C1): the rig puts mode-000
// nodes where the real unit hides the files, points NEO_DB and NEO_SECRET_KEY at them and injects no deps into the jobs.

const WIN = "win11-desktop";

let rig: Rig;
beforeEach(async () => {
	rig = await makeRig({ restic: true, sandbox: true });
});
afterEach(() => rig.dispose());

describe("the restic jobs in the sandbox of an offline unit", () => {
	test("the real runner hides exactly the nodes the rig made mode 000", async () => {
		const calls: string[][] = [];
		const dir = join(rig.base, "sandbox");
		const hidden = offlineInaccessiblePaths({
			NEO_DB: join(dir, "neo.db"),
			NEO_SECRET_KEY: join(dir, "secret.key"),
			NEO_UPLOADS_DIR: join(dir, "uploads"),
		});
		const runner = new SystemdRunner({
			root: join(rig.base, "jobs"),
			inaccessiblePaths: hidden,
			exec: async (_file, args) => {
				calls.push(args);
				return { code: 0, stdout: "", stderr: "" };
			},
		});
		await runner.start({
			id: "abcdef012345",
			kind: "vm.backup",
			argv: ["node", "entry.js"],
			offline: true,
		} as never);
		const property = calls[0]?.find((a) =>
			a.startsWith("--property=InaccessiblePaths="),
		);
		for (const path of hidden) expect(property, path).toContain(`-${path}`);
		for (const path of hidden.filter((p) => p.startsWith(dir)))
			expect(statSync(path).mode & 0o777, path).toBe(0);
	});

	test("a backup, a verify and a restore work without the database or the key, and the password only comes in a file", async () => {
		const started = await rig.backups.run({ name: WIN });
		const view = await finished(rig.jobs, started.jobId);
		expect(view.state === "succeeded" ? "" : view.message).toBe("");
		expect(view.state).toBe("succeeded");

		const verify = await rig.backups.verify(started.backupId);
		expect((await finished(rig.jobs, verify.jobId)).state).toBe("succeeded");

		const restored = await startRestore(rig.backups, {
			backupId: started.backupId,
			mode: "new",
			name: "win-copy",
			firmware: "fresh",
			startAfter: false,
			opId: crypto.randomUUID(),
		} as never);
		const done = await finished(rig.jobs, restored.jobId);
		expect(done.state === "succeeded" ? "" : done.message).toBe("");
		expect(done.state).toBe("succeeded");

		// The password was handed over in a file that is gone, and never sat in a job's folder afterwards.
		for (const call of rig.restic?.calls ?? [])
			expect(call.password).toBe("r".repeat(43));
		for (const id of [started.jobId, verify.jobId, restored.jobId]) {
			const folder = rig.jobs.dirOf(id);
			expect(existsSync(join(folder, "restic.password")), id).toBe(false);
		}
		expect(
			existsSync(rig.stagingDir) ? readdirSync(rig.stagingDir) : [],
		).toEqual([]);
	});

	test("a password the server cannot read fails the backup at once, without a row and without a job left running", async () => {
		const port = rig.backups.deps.restic as NonNullable<
			typeof rig.backups.deps.restic
		>;
		port.password = async () => {
			throw new Error("the vault is closed");
		};
		await expect(rig.backups.run({ name: WIN })).rejects.toThrow(
			"the vault is closed",
		);
		expect(rig.backups.list()).toEqual([]);
	});
});
