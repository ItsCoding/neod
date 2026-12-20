import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { type DockerBackupRig, dockerBackupRig } from "./test-support.js";

// What the VM backups and exports ask of the Docker backup service: the repository, `forget` and `dump` (state encryption E2).

let rig: DockerBackupRig;
beforeEach(async () => {
	rig = await dockerBackupRig();
});
afterEach(async () => {
	await rig.close();
});

describe("the repository for VM backups", () => {
	test("is not there before the Docker backups are set up, and says what to do", async () => {
		const repo = await rig.service.vmRepository();
		expect(repo.ok).toBe(false);
		if (!repo.ok) expect(repo.reason).toMatch(/Set up the backup repository/);
	});

	test("is the Docker backups' repository once it is made: folder, image and share", async () => {
		await rig.setUp();
		const repo = await rig.service.vmRepository();
		expect(repo).toMatchObject({
			ok: true,
			mount: "nas",
			repoDir: `${rig.shareDir}/neo-backups/docker`,
		});
	});

	test("without a restic image it is not there", async () => {
		const bare = await dockerBackupRig({ image: undefined });
		await bare.setUp().catch(() => {});
		const repo = await bare.service.vmRepository();
		expect(repo.ok).toBe(false);
		await bare.close();
	});

	test("forget removes the snapshots by id and refuses anything that is not an id", async () => {
		await rig.setUp();
		const repo = await rig.service.vmRepository();
		if (!repo.ok) throw new Error("no repository");
		const a = rig.restic.seed({ time: 1, tags: ["neo"], paths: ["/vm"] });
		const b = rig.restic.seed({ time: 2, tags: ["neo"], paths: ["/vm"] });
		await rig.service.vmForget([a.id], repo);
		expect(rig.restic.repo?.snapshots.map((s) => s.id)).toEqual([b.id]);
		await expect(
			rig.service.vmForget(["--keep-last=0"], repo),
		).rejects.toMatchObject({ code: "INVALID" });
		const call = rig.restic.calledWith("forget").at(-1);
		expect(JSON.stringify(call?.args)).not.toContain("--keep-last");
		// the password is the vault's, in the env file only
		expect(call?.password).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(JSON.stringify(call?.args)).not.toContain(call?.password ?? "?");
	});

	test("forget leaves out a snapshot that is already gone and removes the others; all gone is done (review 6, N-I1)", async () => {
		await rig.setUp();
		const repo = await rig.service.vmRepository();
		if (!repo.ok) throw new Error("no repository");
		rig.restic.strictForget = true;
		const a = rig.restic.seed({ time: 1, tags: ["neo"], paths: ["/vm"] });
		const b = rig.restic.seed({ time: 2, tags: ["neo"], paths: ["/vm"] });
		const gone = "9".repeat(64);
		await rig.service.vmForget([gone, a.id], repo);
		expect(rig.restic.repo?.snapshots.map((s) => s.id)).toEqual([b.id]);
		await rig.service.vmForget([gone], repo);
		expect(rig.restic.repo?.snapshots.map((s) => s.id)).toEqual([b.id]);
		// another failure is still a failure
		rig.restic.strictForget = false;
		rig.restic.fail.forget = "repository is already locked";
		await expect(rig.service.vmForget([b.id], repo)).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
	});

	test("with fifty snapshots forget finds the one that is gone in the whole list; a list that cannot be read counts nothing as gone", async () => {
		await rig.setUp();
		const repo = await rig.service.vmRepository();
		if (!repo.ok) throw new Error("no repository");
		rig.restic.strictForget = true;
		const all = Array.from({ length: 50 }, (_, i) =>
			rig.restic.seed({ time: i + 1, tags: ["neo", "vm:x"], paths: ["/vm"] }),
		);
		const gone = "9".repeat(64);
		const last = all[49] as { id: string };
		// the list is cut: it says nothing about which of them are there, so the forget does not end quietly
		rig.restic.cutList = 1500;
		await expect(
			rig.service.vmForget([gone, last.id], repo),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(rig.restic.repo?.snapshots).toHaveLength(50);
		await expect(rig.service.vmSnapshots("x", repo)).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		// the whole list: the one that is gone is left out, the last of fifty (which a cut list does not show) is removed
		rig.restic.cutList = undefined;
		expect(await rig.service.vmSnapshots("x", repo)).toHaveLength(50);
		await rig.service.vmForget([gone, last.id], repo);
		expect(rig.restic.repo?.snapshots).toHaveLength(49);
		expect(rig.restic.repo?.snapshots.map((s) => s.id)).not.toContain(last.id);
	});

	test("forget waits for the repository lock for less time than it gives up after (review 6, N-I1)", async () => {
		await rig.setUp();
		const repo = await rig.service.vmRepository();
		if (!repo.ok) throw new Error("no repository");
		const a = rig.restic.seed({ time: 1, tags: ["neo"], paths: ["/vm"] });
		await rig.service.vmForget([a.id], repo);
		const args = rig.restic.calledWith("forget").at(-1)?.args ?? [];
		expect(args[args.indexOf("--retry-lock") + 1]).toBe("2m");
	});

	test("dump returns the text of one file of a snapshot, read-only on the repository", async () => {
		await rig.setUp();
		const repo = await rig.service.vmRepository();
		if (!repo.ok) throw new Error("no repository");
		const snap = rig.restic.seed({ time: 1, tags: ["neo"], paths: ["/vm"] });
		snap.files = new Map([
			["/vm/manifest.json", Buffer.from('{\n  "v": 1\n}\n')],
		]);
		const text = await rig.service.vmDump(snap.id, "/vm/manifest.json", repo);
		expect(JSON.parse(text)).toEqual({ v: 1 });
		const call = rig.restic.calledWith("dump").at(-1);
		expect(call?.args).toContain("--no-lock");
		await expect(
			rig.service.vmDump("zz", "/vm/manifest.json", repo),
		).rejects.toMatchObject({ code: "INVALID" });
	});
});
