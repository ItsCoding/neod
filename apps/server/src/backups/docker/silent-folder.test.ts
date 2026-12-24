import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { opId } from "../../stacks/test-support.js";
import { type DockerBackupRig, dockerBackupRig } from "./test-support.js";

// A stack's folder or a bind on a share whose server is gone: a look there never ends. That is not a folder that is not
// there: a run fails and says so, and nothing is forgotten.

const gone = vi.hoisted(() => ({ folder: "" }));
/** The real timer, kept before a test fakes it: the clock must not run far ahead of the disk. */
const later = globalThis.setTimeout;
vi.mock("node:fs/promises", async (original) => {
	const real = await original<typeof import("node:fs/promises")>();
	return {
		...real,
		statfs: (path: string, ...rest: unknown[]) =>
			gone.folder !== "" && String(path).startsWith(gone.folder)
				? new Promise(() => {})
				: real.statfs(path, ...(rest as [])),
	};
});

let rig: DockerBackupRig;
let media = "";

beforeEach(async () => {
	gone.folder = "";
	rig = await dockerBackupRig();
	media = join(rig.bindsDir, "media");
	mkdirSync(media, { recursive: true });
	writeFileSync(join(media, "a.txt"), "a");
	await rig.setUp();
	await rig.deploy(
		"app",
		`services:\n  web:\n    image: busybox:1.36\n    command: sleep 3600\n    volumes:\n      - ${media}:/media\n`,
		["bind_outside_roots"],
	);
	await rig.service.setBinds("app", [{ source: media, enabled: true }]);
});
afterEach(async () => {
	vi.useRealTimers();
	gone.folder = "";
	await rig.close();
});

const projectDir = () => {
	const row = rig.h.service.store.byName("app");
	if (!row) throw new Error("no stack");
	return rig.h.service.layoutOf(row).projectDir;
};
/** As after a restart of neod: what the stack has is worked out again. */
const forgetAnalysis = () => rig.h.service["analysed"].clear();

/** How `work` ends, with the clock moved until it does. */
async function end(work: () => Promise<unknown>): Promise<string> {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
	let ended = "still waiting";
	work().then(
		() => {
			ended = "done";
		},
		(error: Error) => {
			ended = error.message;
		},
	);
	for (let n = 0; n < 2000 && ended === "still waiting"; n++) {
		await new Promise((turn) => later(turn, 5));
		await vi.advanceTimersByTimeAsync(100);
	}
	vi.useRealTimers();
	return ended;
}

const switchedOn = async () =>
	(await rig.service.bindsOf("app")).map((b) => b.enabled);

describe("a folder that does not answer", () => {
	test("the stack's folder: the run fails and says so, nothing is taken", async () => {
		gone.folder = projectDir();
		expect(await end(() => rig.service.runNow("app"))).toMatch(
			/did not answer within 30 seconds/,
		);
		expect(rig.restic.calledWith("backup")).toEqual([]);
	});

	test("a switched-on bind: the run fails instead of taking less", async () => {
		gone.folder = media;
		expect(await end(() => rig.service.runNow("app"))).toContain(
			`${media}: It does not answer`,
		);
		expect(rig.restic.calledWith("backup")).toEqual([]);
	});

	test.each([
		["a run", () => rig.service.runNow("app")],
		["the list for an auto-update", () => rig.service.mountsOf("app")],
	])(
		"a sleeping disk gets its 30 seconds after a restart too: %s",
		async (_, work) => {
			forgetAnalysis();
			gone.folder = media;
			expect(await end(work)).toContain(
				`${media} did not answer within 30 seconds`,
			);
		},
	);

	test("the safety copy before an update fails too", async () => {
		gone.folder = projectDir();
		expect(
			await end(() =>
				rig.service.backupBeforeUpdate("app", {
					mounts: ["project"],
					runId: "run-1",
				}),
			),
		).toMatch(/did not answer/);
	});

	test("what a stack has is not listed as if its folder were gone", async () => {
		gone.folder = projectDir();
		expect(await end(() => rig.service.mountsOf("app"))).toMatch(
			/did not answer/,
		);
	});

	test("a restore of the project folder says why it cannot start", async () => {
		gone.folder = projectDir();
		expect(
			await end(() =>
				rig.service.restore({
					stack: "app" as never,
					snapshotId: "0123456789abcdef",
					item: { kind: "projectDir" },
					target: "in-place",
					confirm: "app",
					opId: opId(),
				}),
			),
		).toMatch(/did not answer/);
	});

	test("no switch is forgotten because what the stack binds cannot be told", async () => {
		gone.folder = media;
		forgetAnalysis();
		expect(await end(() => rig.service.bindsOfHealed("app"))).toMatch(
			/did not answer/,
		);
		gone.folder = "";
		// (the looks that never end are still under way, so the real folder is not asked: its switch is read as stored)
		forgetAnalysis();
		const row = rig.h.service.store.byName("app");
		expect(row && rig.service.bindMounts(row.id)).toEqual([
			{ source: media, enabled: true },
		]);
	});
});

test("with the folders answering, the switch and the run are as ever", async () => {
	expect(await switchedOn()).toEqual([true]);
	const { jobId } = await rig.service.runNow("app");
	await rig.done(jobId);
	expect(rig.h.jobs.get(jobId)?.state).toBe("succeeded");
});
