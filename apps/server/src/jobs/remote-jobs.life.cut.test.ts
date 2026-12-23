import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { BoxAnswerLost } from "@neo/host";
import { afterEach, describe, expect, test } from "vitest";
import type { HoldStep } from "../agent/stacks-rig.js";
import {
	type BoxHarness,
	boxHarness,
	boxInput,
} from "../stacks/box-test-support.js";
import { opId, waitFor } from "../stacks/test-support.js";

// The rest of a stack's life on another box (second-box phase 3): start, stop, restart, down, up, delete and rollback, cut
// off at every step by a lost connection, a restart of this server, a killed unit and a power loss of the box. Each ends
// with the invariants: nothing is settled but from the box's word (I1), nothing runs twice (I2), a delete removes only the
// app's own files and this server forgets the app only after the box's "done" (I5), and nothing is retried by itself (I7).

const SECRET = "neo-life-secret-value-3";

let t: BoxHarness;

afterEach(async () => {
	await t.close();
});

async function start(compose?: string) {
	t = await boxHarness();
	await t.h.service.create(
		boxInput("web", {
			...(compose ? { compose } : {}),
			env: [{ key: "TOKEN", value: SECRET, kind: "secret" }],
		}),
	);
	await deployed();
}

const found = () => t.h.service.store.byName("web");
const row = () => {
	const stack = found();
	if (!stack) throw new Error("no stack");
	return stack;
};
const view = (jobId: string) => t.h.jobs.get(jobId);
const over = (jobId: string) =>
	!["queued", "running"].includes(view(jobId)?.state ?? "queued");

async function ended(jobId: string) {
	await waitFor(() => over(jobId), "the job's end");
	return view(jobId);
}

async function deployed() {
	const started = await t.h.service.deploy({
		name: "web" as never,
		opId: opId(),
		acknowledge: [],
	});
	await ended(started.jobId);
	expect(view(started.jobId)).toMatchObject({ state: "succeeded" });
	await waitFor(async () => !t.h.service.busyByName().has("web"), "idle");
	return started;
}

type Action = "up" | "down" | "restart" | "stop" | "start";
const act = (action: Action) =>
	t.h.service.action({ name: "web" as never, action, opId: opId() });

const remove = (
	o: { removeVolumes?: boolean; removeProjectDir?: boolean } = {},
) =>
	t.h.service.delete({
		name: "web" as never,
		confirm: "web",
		opId: opId(),
		removeVolumes: o.removeVolumes ?? true,
		removeProjectDir: o.removeProjectDir ?? true,
	});

const projectDir = () => join(t.stacks.deps.roots.projects, "web");
let id = "";
const stateDir = () => join(t.stacks.deps.roots.state, id);
const states = async () =>
	(await t.stacks.docker.containers({ project: "web", all: true })).map(
		(c) => c.state,
	);
const volumes = async () =>
	(await t.stacks.docker.volumes()).map((v) => v.name);
const gone = () => found() === null;

/** What the box holds of the app is gone, and so is what this server keeps. */
async function nothingLeft() {
	await waitFor(gone, "the rows gone");
	expect(await states()).toEqual([]);
	expect(existsSync(projectDir())).toBe(false);
	expect(existsSync(stateDir())).toBe(false);
	expect(t.h.secrets.has(`stack/${id}/env/TOKEN`)).toBe(false);
}

/** Changes what `applyStart` does, once. */
function onSend(
	change: (send: () => Promise<{ started: boolean }>) => Promise<{
		started: boolean;
	}>,
) {
	const dockers = t.h.host.dockers;
	const real = dockers.stacksOf.bind(dockers);
	dockers.stacksOf = (boxId) => {
		const stacks = real(boxId);
		return {
			...stacks,
			applyStart: (...args) => {
				dockers.stacksOf = real;
				return change(() => stacks.applyStart(...args));
			},
		};
	};
}
const lost = () => new BoxAnswerLost("UNAVAILABLE", "lost");

/** No secret in any file of either computer but the box's `secrets.env`. */
function noSecretElsewhere() {
	const holds = [t.h.dirs.base, t.h.dirs.projects, t.stacks.base]
		.filter((dir) => existsSync(dir))
		.flatMap((dir) =>
			readdirSync(dir, { recursive: true, withFileTypes: true })
				.filter((entry) => entry.isFile())
				.map((entry) => join(entry.parentPath, entry.name)),
		)
		.filter((path) => !path.startsWith(t.h.dirs.tmp))
		.filter((path) => readFileSync(path, "latin1").includes(SECRET));
	expect(holds.filter((p) => p !== join(stateDir(), "secrets.env"))).toEqual(
		[],
	);
}

/** Holds the box's unit at `step`, then cuts the box off until the job says that it waits. */
async function cutAt(step: HoldStep, begin: () => Promise<{ jobId: string }>) {
	const hold = t.stacks.holdAt(step);
	const started = await begin();
	await hold.reached;
	t.box.setAway(true);
	await waitFor(
		() => view(started.jobId)?.message === "Waiting for box-2",
		"waiting",
	);
	return { started, hold };
}

describe("an action on a stack of a box", () => {
	test.each([
		["stop", ["exited"]],
		["down", []],
		["restart", ["running"]],
	] as const)("%s runs there and settles here", async (action, after) => {
		await start();
		id = row().id;
		const started = await act(action);
		expect(await ended(started.jobId)).toMatchObject({ state: "succeeded" });
		expect(await states()).toEqual(after);
		expect(t.h.jobs.row(started.jobId)?.box).toBe("box-00000b02");
		noSecretElsewhere();
	});

	test.each(["start", "up"] as const)(
		"%s brings a stopped stack back",
		async (action) => {
			await start();
			id = row().id;
			await ended((await act(action === "up" ? "down" : "stop")).jobId);
			const started = await act(action);
			expect(await ended(started.jobId)).toMatchObject({ state: "succeeded" });
			expect(await states()).toEqual(["running"]);
		},
	);

	test("of a stack that never ran there says so", async () => {
		t = await boxHarness();
		await t.h.service.create(boxInput("web"));
		const started = await act("start");
		expect(await ended(started.jobId)).toMatchObject({
			state: "failed",
			message: "the stack has not been deployed yet",
		});
	});

	test("waits for the box, takes nothing else meanwhile, and settles once", async () => {
		await start();
		const { started, hold } = await cutAt("action", () => act("stop"));
		await expect(act("start")).rejects.toMatchObject({
			message: "box-2 is offline.",
		});
		await expect(remove()).rejects.toMatchObject({
			message: "box-2 is offline.",
		});
		expect(view(started.jobId)?.state).toBe("running");
		hold.release();
		t.box.setAway(false);
		expect(await ended(started.jobId)).toMatchObject({ state: "succeeded" });
		expect(await states()).toEqual(["exited"]);
	});

	test("goes on through a restart of this server", async () => {
		await start();
		const hold = t.stacks.holdAt("action");
		const started = await act("stop");
		await hold.reached;
		await waitFor(
			() => t.h.jobs.row(started.jobId)?.remote === "pending",
			"handed over",
		);
		await t.restart();
		expect(view(started.jobId)?.state).toBe("running");
		await expect(act("start")).rejects.toMatchObject({ code: "CONFLICT" });
		hold.release();
		expect(await ended(started.jobId)).toMatchObject({ state: "succeeded" });
	});

	test("that was never sent fails here and the box does nothing", async () => {
		await start();
		onSend(async () => {
			throw new Error("no connection");
		});
		const started = await act("stop");
		expect(await ended(started.jobId)).toMatchObject({ state: "failed" });
		expect(await states()).toEqual(["running"]);
	});

	test("whose input never arrives ends as cut off before it started", async () => {
		await start();
		onSend(async () => {
			throw lost();
		});
		const started = await act("stop");
		expect(await ended(started.jobId)).toMatchObject({
			state: "interrupted",
			message:
				"«Stop» of web on box-2 was cut off before it started there. Try it again.",
		});
		expect(await states()).toEqual(["running"]);
	});

	test.each(["killed", "a power loss"] as const)(
		"%s: interrupted and said so, not retried, and the next one works",
		async (how) => {
			await start();
			const hold = t.stacks.holdAt("action");
			const started = await act("stop");
			await hold.reached;
			if (how === "killed") t.stacks.kill(started.jobId);
			else t.stacks.powerLoss();
			expect(await ended(started.jobId)).toMatchObject({
				state: "interrupted",
				message: "«Stop» of web on box-2 was cut off at «Stop». Try it again.",
			});
			expect(await states()).toEqual(["running"]);
			const again = await act("stop");
			expect(await ended(again.jobId)).toMatchObject({ state: "succeeded" });
		},
	);

	test("cancelled while the box is away ends only when the box says so", async () => {
		await start();
		const { started, hold } = await cutAt("action", () => act("stop"));
		await t.h.jobs.cancel(started.jobId);
		await new Promise((resolve) => setTimeout(resolve, 60));
		expect(view(started.jobId)?.state).toBe("running");
		t.box.setAway(false);
		expect(await ended(started.jobId)).toMatchObject({ state: "cancelled" });
		hold.release();
	});
});

describe("the delete of a stack of a box", () => {
	test("removes what is the app's there, then the rows and secrets here", async () => {
		await start();
		id = row().id;
		expect(existsSync(join(stateDir(), "owner.json"))).toBe(true);
		const started = await remove();
		expect(await ended(started.jobId)).toMatchObject({ state: "succeeded" });
		await nothingLeft();
	});

	/** An app with a volume of its own and one whose name the file gives away. */
	const VOLUMES =
		"services:\n  web:\n    image: traefik/whoami:latest\n    volumes:\n      - data:/data\n      - shared:/shared\nvolumes:\n  data:\n  shared:\n    name: other_data\n";

	/** `other_data` is there before the app: it carries the label of the project that made it. */
	async function withVolumes() {
		t = await boxHarness();
		await t.stacks.docker.createVolume({
			name: "other_data",
			labels: { "com.docker.compose.project": "other" },
		} as never);
		await t.h.service.create(boxInput("web", { compose: VOLUMES }));
		await deployed();
		id = row().id;
		expect(await volumes()).toEqual(
			expect.arrayContaining(["web_data", "other_data"]),
		);
	}

	test("keeps the volumes and the folder unless they are asked for", async () => {
		await withVolumes();
		const before = await volumes();
		const started = await remove({
			removeVolumes: false,
			removeProjectDir: false,
		});
		await ended(started.jobId);
		await waitFor(gone, "the rows gone");
		expect(await volumes()).toEqual(before);
		expect(existsSync(projectDir())).toBe(true);
		expect(existsSync(stateDir())).toBe(false);
	});

	test("removes only the volumes that carry the app's own label", async () => {
		await withVolumes();
		const started = await remove();
		expect(await ended(started.jobId)).toMatchObject({ state: "succeeded" });
		await nothingLeft();
		expect(await volumes()).not.toContain("web_data");
		expect(await volumes()).toContain("other_data");
	});

	test("of an app whose computer was removed forgets it here and says so", async () => {
		await start();
		id = row().id;
		t.boxes.find = () => null;
		t.boxes.gone = () => true;
		await expect(act("stop")).rejects.toMatchObject({
			message: "That computer is not one of your computers any more.",
		});
		// a folder of this server with the app's name is not this app's: it stays
		const here = join(t.h.dirs.projects, "web");
		mkdirSync(here, { recursive: true });
		const started = await remove();
		const end = await ended(started.jobId);
		expect(end).toMatchObject({
			state: "succeeded",
			message:
				"The computer it ran on was removed: only what neod kept of the app is deleted here",
		});
		await waitFor(gone, "the rows gone");
		expect(t.h.secrets.has(`stack/${id}/env/TOKEN`)).toBe(false);
		expect(existsSync(here)).toBe(true);
		// nothing was asked of that computer
		expect(await states()).toEqual(["running"]);
		expect(existsSync(stateDir())).toBe(true);
	});

	test("is refused while the box is away", async () => {
		await start();
		t.box.setAway(true);
		await waitFor(
			async () => (await t.h.service.list())[0]?.offlineSince !== undefined,
			"away",
		);
		await expect(remove()).rejects.toMatchObject({
			message: "box-2 is offline.",
		});
		expect(found()).not.toBeNull();
	});

	test.each([
		"down",
		"remove:volumes",
		"remove:folder",
		"remove:state",
	] as const)(
		"a power loss at %s: the app stays here, and deleting again finishes it",
		async (step) => {
			await start();
			id = row().id;
			const hold = t.stacks.holdAt(step);
			const started = await remove();
			await hold.reached;
			t.stacks.powerLoss();
			const end = await ended(started.jobId);
			expect(end?.state).toBe("interrupted");
			expect(end?.message).toMatch(
				/^The removal of web from box-2 was cut off at «.+»\. Delete it again\.$/,
			);
			// nothing was forgotten here
			expect(found()).not.toBeNull();
			expect(t.h.secrets.has(`stack/${id}/env/TOKEN`)).toBe(true);
			const again = await remove();
			expect(await ended(again.jobId)).toMatchObject({ state: "succeeded" });
			await nothingLeft();
		},
	);

	test("a power loss between the owner file and its folder: deleting again finishes it", async () => {
		await start();
		id = row().id;
		const hold = t.stacks.holdAt("remove:owner");
		const started = await remove();
		await hold.reached;
		t.stacks.powerLoss();
		expect((await ended(started.jobId))?.state).toBe("interrupted");
		const again = await remove();
		expect(await ended(again.jobId)).toMatchObject({ state: "succeeded" });
		await nothingLeft();
	});

	test.each(["down", "remove:folder"] as const)(
		"cut off at %s: the rows stay until the box says done",
		async (step) => {
			await start();
			id = row().id;
			const { started, hold } = await cutAt(step, () => remove());
			expect(found()).not.toBeNull();
			await expect(deployed()).rejects.toMatchObject({
				message: "box-2 is offline.",
			});
			hold.release();
			t.box.setAway(false);
			expect(await ended(started.jobId)).toMatchObject({ state: "succeeded" });
			await nothingLeft();
		},
	);

	test("finishes after a restart of this server", async () => {
		await start();
		id = row().id;
		const hold = t.stacks.holdAt("down");
		const started = await remove();
		await hold.reached;
		await waitFor(
			() => t.h.jobs.row(started.jobId)?.remote === "pending",
			"handed over",
		);
		await t.restart();
		// the order of app.ts
		await t.h.service.settleDeletes();
		expect(found()).not.toBeNull();
		await expect(act("start")).rejects.toMatchObject({ code: "CONFLICT" });
		hold.release();
		await ended(started.jobId);
		await nothingLeft();
	});

	test("whose unit ended while this server was down is finished at its start", async () => {
		await start();
		id = row().id;
		const { started, hold } = await cutAt("down", () => remove());
		hold.release();
		await t.stacks.ended(started.jobId);
		await t.restart();
		await t.h.service.settleDeletes();
		expect(found()).not.toBeNull();
		t.box.setAway(false);
		await ended(started.jobId);
		await nothingLeft();
	});

	test("whose answer was lost is followed; one whose input never arrives keeps the app", async () => {
		await start();
		id = row().id;
		onSend(async () => {
			throw lost();
		});
		const started = await remove();
		expect((await ended(started.jobId))?.state).toBe("interrupted");
		expect(found()).not.toBeNull();
		expect(await states()).toEqual(["running"]);
		onSend(async (send) => {
			await send();
			throw lost();
		});
		const again = await remove();
		expect(await ended(again.jobId)).toMatchObject({ state: "succeeded" });
		await nothingLeft();
	});

	test("refused by the box keeps the app, its folder and its secrets", async () => {
		await start();
		id = row().id;
		writeFileSync(join(stateDir(), "owner.json"), "{");
		const started = await remove();
		const end = await ended(started.jobId);
		expect(end?.state).toBe("failed");
		expect(end?.message).toContain("owner.json is damaged");
		expect(found()).not.toBeNull();
		expect(await states()).toEqual(["running"]);
		expect(existsSync(projectDir())).toBe(true);
		expect(t.h.secrets.has(`stack/${id}/env/TOKEN`)).toBe(true);
	});

	test("a box removed with forget takes what this server keeps and nothing there", async () => {
		await start();
		id = row().id;
		const box = row().box as string;
		expect(t.h.service.countOn(box)).toBe(1);
		expect(t.h.service.countOn("local")).toBe(0);
		await t.h.service.forgetBox("local");
		expect(found()).not.toBeNull();
		await t.h.service.forgetBox(box);
		expect(found()).toBeNull();
		expect(t.h.secrets.has(`stack/${id}/env/TOKEN`)).toBe(false);
		expect(await states()).toEqual(["running"]);
		expect(existsSync(projectDir())).toBe(true);
	});

	test("a job there counts for Remove box, until it is cancelled and the box may never answer", async () => {
		await start();
		const box = row().box as string;
		expect(t.h.service.changingOn(box, false)).toBe(false);
		const hold = t.stacks.holdAt("action");
		const started = await act("stop");
		await hold.reached;
		t.box.setAway(true);
		expect(t.h.service.changingOn(box, false)).toBe(true);
		// still wanted: the box may come back and end it
		expect(t.h.service.changingOn(box, true)).toBe(true);
		expect(t.h.service.changingOn("local", true)).toBe(false);
		await t.h.jobs.cancel(started.jobId);
		expect(t.h.service.changingOn(box, false)).toBe(true);
		expect(t.h.service.changingOn(box, true)).toBe(false);
		t.box.setAway(false);
		await ended(started.jobId);
		expect(t.h.service.changingOn(box, false)).toBe(false);
	});

	test("of a stack that was never deployed forgets it here and touches nothing there", async () => {
		t = await boxHarness();
		await t.h.service.create(boxInput("web"));
		id = row().id;
		const started = await remove();
		expect(await ended(started.jobId)).toMatchObject({ state: "succeeded" });
		await waitFor(gone, "the rows gone");
		expect(readdirSync(t.stacks.deps.roots.projects)).toEqual([]);
	});
});

describe("the rollback of a stack of a box", () => {
	const note = () => join(projectDir(), "note.txt");
	const rollback = (rev: number) =>
		t.h.service.rollback({ name: "web" as never, rev, opId: opId() });
	const revision = (rev: number) => t.h.service.store.revision(row().id, rev);

	async function twoRevisions() {
		await start();
		id = row().id;
		// r1 has no note; a file and the compose file change before r2
		writeFileSync(note(), "first\n");
		await deployed();
		writeFileSync(note(), "second\n");
		const compose = await t.h.service.composeGet("web");
		await t.h.service.composeSave({
			name: "web" as never,
			text: `${compose.text}    command: sleep 60\n`,
			baseSha256: compose.sha256,
		});
		await deployed();
	}

	test("puts the files of that revision back there, with its compose file", async () => {
		await twoRevisions();
		const started = await rollback(2);
		expect(await ended(started.jobId)).toMatchObject({ state: "succeeded" });
		expect(readFileSync(note(), "utf8")).toBe("first\n");
		expect(readFileSync(join(projectDir(), "compose.yaml"), "utf8")).toBe(
			revision(2)?.composeText,
		);
		expect(revision(started.rev)).toMatchObject({ result: "succeeded" });
		expect(revision(started.rev)?.note ?? "").not.toContain("were not on");
		noSecretElsewhere();
	});

	test("without the copy of the files there, says so and rolls back the rest", async () => {
		await twoRevisions();
		const { rmSync } = await import("node:fs");
		rmSync(join(stateDir(), "files.git"), { recursive: true, force: true });
		const started = await rollback(2);
		expect(await ended(started.jobId)).toMatchObject({ state: "succeeded" });
		expect(readFileSync(note(), "utf8")).toBe("second\n");
		expect(revision(started.rev)?.note).toBe(
			"The files of r2 were not on box-2; the compose file and settings were rolled back.",
		);
	});

	test.each(["pull", "up"] as const)(
		"cut off at %s: settles once, from the box's word",
		async (step) => {
			await twoRevisions();
			const { started, hold } = await cutAt(step, () => rollback(2));
			hold.release();
			t.box.setAway(false);
			expect(await ended(started.jobId)).toMatchObject({ state: "succeeded" });
		},
	);

	test("killed during the start: interrupted, and rolling back again works", async () => {
		await twoRevisions();
		const hold = t.stacks.holdAt("up");
		const started = await rollback(2);
		await hold.reached;
		t.stacks.kill(started.jobId);
		expect((await ended(started.jobId))?.state).toBe("interrupted");
		const again = await rollback(2);
		expect(await ended(again.jobId)).toMatchObject({ state: "succeeded" });
		expect(readFileSync(note(), "utf8")).toBe("first\n");
	});
});

describe("an update of a stack of a box", () => {
	test("pulls again and deploys what is deployed there", async () => {
		await start();
		const pulls = t.stacks.pulls.length;
		await deployed();
		expect(t.stacks.pulls.length).toBe(pulls + 1);
	});

	test("never runs by itself", async () => {
		await start();
		await expect(t.h.service.deployImageUpdate("web")).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(() => t.h.service.requestAutoDeploy("web", "image-update")).toThrow(
			/Automatic updates need a backup/,
		);
	});
});
