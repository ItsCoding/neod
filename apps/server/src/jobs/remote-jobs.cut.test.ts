import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";
import { BoxAnswerLost } from "@neo/host";
import { BoxJobStatus, NeoError, STACK_OPS } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import {
	type BoxHarness,
	boxHarness,
	boxInput,
} from "../stacks/box-test-support.js";
import { opId, waitFor } from "../stacks/test-support.js";

// Every place where the deploy of a stack on another box can be cut off: plan, hand-over and apply, by a lost connection, a
// restart of this server, a killed unit on either computer and a power loss of the box. Each ends with the invariants: the
// revision is settled once and from the box's word (I1), one apply ran at most (I2), the server asks after any restart (I3,
// I6), the box's state files are a whole set (I4), an interrupted deploy says where (I7), and no secret is on either
// computer outside the box's own 0600 files.

const SECRET = "neo-cut-secret-value-7";
const CUT =
	/^The deploy of web on box-2 was cut off .*Deploy again or roll back\.$/;

let t: BoxHarness;

afterEach(async () => {
	await t.close();
});

async function start(o: Parameters<typeof boxHarness>[0] = {}) {
	t = await boxHarness(o);
	await t.h.service.create(
		boxInput("web", {
			env: [{ key: "TOKEN", value: SECRET, kind: "secret" }],
		}),
	);
}

const row = () => {
	const found = t.h.service.store.byName("web");
	if (!found) throw new Error("no stack");
	return found;
};

const deploy = () =>
	t.h.service.deploy({ name: "web" as never, opId: opId(), acknowledge: [] });

const revision = (rev: number) => t.h.service.store.revision(row().id, rev);

/** The revision and the job are over. */
async function settled(started: { jobId: string; rev: number }) {
	await waitFor(
		() =>
			revision(started.rev)?.result !== "running" &&
			!["queued", "running"].includes(t.h.jobs.get(started.jobId)?.state ?? ""),
		"settled",
	);
	return {
		revision: revision(started.rev),
		job: t.h.jobs.get(started.jobId),
	};
}

function filesUnder(dir: string): [string, string][] {
	if (!existsSync(dir)) return [];
	return readdirSync(dir, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => {
			const path = join(entry.parentPath, entry.name);
			return [path, readFileSync(path, "latin1")];
		});
}

/**
 * No secret anywhere on either computer but in the box's `secrets.env`, and no input file left. The plan's private folder is
 * left out: a job unit of this server has `PrivateTmp`, so it goes with the unit even when that is killed.
 */
function noSecretLeft() {
	const holds = [t.h.dirs.base, t.h.dirs.projects, t.stacks.base]
		.flatMap(filesUnder)
		.filter(([path]) => !path.startsWith(t.h.dirs.tmp))
		.filter(([, text]) => text.includes(SECRET))
		.map(([path]) => relative(t.stacks.deps.roots.state, path));
	expect(holds.filter((p) => p !== join(row().id, "secrets.env"))).toEqual([]);
	expect(
		filesUnder(t.stacks.base).filter(([p]) => p.endsWith("input.json")),
	).toEqual([]);
}

/** The next deploy works and leaves one whole set. */
async function deploysAgain() {
	const done = await settled(await deploy());
	expect(done.revision).toMatchObject({ result: "succeeded" });
	const state = readdirSync(join(t.stacks.deps.roots.state, row().id));
	expect(state).toContain("frozen.json");
	expect(
		state.filter((f) => f.includes(".next") || f === "apply.commit"),
	).toEqual([]);
	noSecretLeft();
}

/** Changes what `applyStart` does, once. */
function onSend(
	change: (send: () => Promise<{ started: boolean }>) => Promise<{
		started: boolean;
	}>,
) {
	const dockers = t.h.host.dockers;
	const real = dockers.stacksOf.bind(dockers);
	dockers.stacksOf = (id) => {
		const stacks = real(id);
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
const message = (jobId: string) => t.h.jobs.get(jobId)?.message;

describe("the connection is lost", () => {
	test("before the hand-over: the deploy fails here and nothing is sent", async () => {
		await start();
		onSend(async () => {
			t.box.setAway(true);
			throw new Error("no connection");
		});
		const done = await settled(await deploy());
		expect(done.revision).toMatchObject({ result: "failed" });
		expect(t.stacks.ups).toEqual([]);
		t.box.setAway(false);
		await waitFor(() => t.box.connection.state.link === "online", "back");
		await deploysAgain();
	});

	test("after the box took the input, before its answer: the deploy is followed and settles once", async () => {
		await start();
		onSend(async (send) => {
			await send();
			throw lost();
		});
		const done = await settled(await deploy());
		expect(done.revision).toMatchObject({ result: "succeeded" });
		expect(t.stacks.ups).toEqual(["web"]);
		noSecretLeft();
	});

	test("while the input is on its way, and it never arrives: cut off before it started, and it cannot start late", async () => {
		await start();
		onSend(async () => {
			throw lost();
		});
		const started = await deploy();
		const done = await settled(started);
		expect(done.revision?.result).toBe("interrupted");
		expect(done.revision?.note).toMatch(CUT);
		expect(done.revision?.note).toContain("before it started");
		expect(done.job?.state).toBe("interrupted");
		// the box keeps the word that this job never starts
		await expect(
			t.box.remoteDocker.stacks.applyStart(
				{
					jobId: started.jobId,
					stackId: row().id as never,
					name: "web" as never,
					action: "deploy",
				},
				Buffer.from("{}"),
			),
		).rejects.toThrow();
		expect(t.stacks.ups).toEqual([]);
		await deploysAgain();
	});

	test.each(["config", "pull", "up", "after-up"] as const)(
		"at %s of the apply: the job waits, takes no other deploy, and settles when the box is back",
		async (step) => {
			await start();
			const hold = t.stacks.holdAt(step);
			const started = await deploy();
			await hold.reached;
			t.box.setAway(true);
			await waitFor(
				() => message(started.jobId) === "Waiting for box-2",
				"waiting",
			);
			expect(revision(started.rev)?.result).toBe("running");
			await expect(deploy()).rejects.toMatchObject({
				message: "box-2 is offline.",
			});
			hold.release();
			t.box.setAway(false);
			const done = await settled(started);
			expect(done.revision).toMatchObject({ result: "succeeded" });
			expect(t.stacks.ups).toEqual(["web"]);
			noSecretLeft();
		},
	);
});

describe("this server is restarted", () => {
	test.each(["pull", "up"] as const)(
		"at %s: the box's unit goes on and is followed again",
		async (step) => {
			await start();
			const hold = t.stacks.holdAt(step);
			const started = await deploy();
			await hold.reached;
			await waitFor(
				() => t.h.jobs.row(started.jobId)?.remote === "pending",
				"handed over",
			);
			await t.restart();
			expect(revision(started.rev)?.result).toBe("running");
			await expect(deploy()).rejects.toMatchObject({ code: "CONFLICT" });
			hold.release();
			const done = await settled(started);
			expect(done.revision).toMatchObject({ result: "succeeded" });
			expect(t.stacks.ups).toEqual(["web"]);
			noSecretLeft();
		},
	);

	test("after the unit ended there and before anybody heard it: settled from the box's word", async () => {
		await start();
		const hold = t.stacks.holdAt("up");
		const started = await deploy();
		await hold.reached;
		t.box.setAway(true);
		hold.release();
		await t.stacks.ended(started.jobId);
		await t.restart();
		expect(revision(started.rev)?.result).toBe("running");
		t.box.setAway(false);
		const done = await settled(started);
		expect(done.revision).toMatchObject({ result: "succeeded" });
		noSecretLeft();
	});

	test("while its job still sends the input: that the box does not know it yet ends nothing", async () => {
		await start({ runner: { delayMs: 5 } });
		let go = () => {};
		const gate = new Promise<void>((resolve) => {
			go = resolve;
		});
		let sending = () => {};
		const reached = new Promise<void>((resolve) => {
			sending = resolve;
		});
		onSend(async (send) => {
			sending();
			await gate;
			return await send();
		});
		const started = await deploy();
		await reached;
		await t.restart();
		// many rounds of the follower
		await new Promise((resolve) => setTimeout(resolve, 150));
		expect(revision(started.rev)?.result).toBe("running");
		go();
		const done = await settled(started);
		expect(done.revision).toMatchObject({ result: "succeeded" });
		expect(t.stacks.ups).toEqual(["web"]);
	});

	test("while the box is on another release: the job is still followed", async () => {
		await start();
		const hold = t.stacks.holdAt("pull");
		const started = await deploy();
		await hold.reached;
		const find = t.boxes.find.bind(t.boxes);
		t.boxes.find = (id) => {
			const box = find(id);
			return box ? { ...box, link: "mismatch" } : null;
		};
		await t.restart();
		await expect(deploy()).rejects.toThrow(/busy|being updated/);
		hold.release();
		const done = await settled(started);
		expect(done.revision).toMatchObject({ result: "succeeded" });
	});
});

describe("this server's job unit is killed", () => {
	const kill = (jobId: string) =>
		(t.h.runner as unknown as { kill(id: string): void }).kill(jobId);

	test("in plan: interrupted here, and the box never hears of it", async () => {
		await start({ runner: { delayMs: 5 } });
		const dockers = t.h.host.dockers;
		const real = dockers.stacksOf.bind(dockers);
		let asked = () => {};
		const reached = new Promise<void>((resolve) => {
			asked = resolve;
		});
		dockers.stacksOf = (id) => ({
			...real(id),
			check: () => {
				asked();
				return new Promise(() => {});
			},
		});
		const started = await deploy();
		await reached;
		dockers.stacksOf = real;
		kill(started.jobId);
		const done = await settled(started);
		expect(done.revision?.result).toBe("interrupted");
		expect(t.h.jobs.row(started.jobId)?.remote).toBeNull();
		expect(await t.box.remoteDocker.stacks.list()).toEqual([]);
		await deploysAgain();
	});

	test.each(["before", "after"] as const)(
		"%s the input left: only the box's word ends it",
		async (when) => {
			await start({ runner: { delayMs: 5 } });
			const hold = t.stacks.holdAt("up");
			let sent = () => {};
			const reached = new Promise<void>((resolve) => {
				sent = resolve;
			});
			onSend(async (send) => {
				if (when === "after") await send();
				sent();
				return new Promise(() => {});
			});
			const started = await deploy();
			await reached;
			expect(t.h.jobs.row(started.jobId)?.remote).toBe("pending");
			expect(revision(started.rev)?.result).toBe("running");
			kill(started.jobId);
			hold.release();
			const done = await settled(started);
			if (when === "after") {
				expect(done.revision).toMatchObject({ result: "succeeded" });
				expect(t.stacks.ups).toEqual(["web"]);
			} else {
				expect(done.revision?.result).toBe("interrupted");
				expect(done.revision?.note).toMatch(CUT);
				expect(t.stacks.ups).toEqual([]);
			}
			noSecretLeft();
		},
	);
});

describe("the box's unit dies", () => {
	test.each([
		["killed", "config", "Validate"],
		["killed", "pull", "Pull images"],
		["killed", "up", "Start"],
		["a power loss", "up", "Start"],
		["a power loss", "after-up", "Start"],
	] as const)(
		"%s at %s: interrupted at «%s», said so, and nothing is retried",
		async (how, at, label) => {
			await start();
			const hold = t.stacks.holdAt(at);
			const started = await deploy();
			await hold.reached;
			if (how === "killed") t.stacks.kill(started.jobId);
			else {
				t.box.setAway(true);
				t.stacks.powerLoss();
				await waitFor(
					() => message(started.jobId) === "Waiting for box-2",
					"waiting",
				);
				t.box.setAway(false);
			}
			const done = await settled(started);
			expect(done.revision?.result).toBe("interrupted");
			expect(done.revision?.note).toBe(
				`The deploy of web on box-2 was cut off at «${label}». Deploy again or roll back.`,
			);
			expect(t.remote.attention()).toEqual([
				expect.objectContaining({ detail: done.revision?.note }),
			]);
			const ups = t.stacks.ups.length;
			await new Promise((resolve) => setTimeout(resolve, 60));
			expect(t.stacks.ups.length).toBe(ups);
			noSecretLeft();
			await deploysAgain();
			expect(t.remote.attention()).toEqual([]);
		},
	);
});

describe("a cancel", () => {
	test("while the box is away is kept, sent when it is back, and settles only then", async () => {
		await start();
		const hold = t.stacks.holdAt("pull");
		const started = await deploy();
		await hold.reached;
		await waitFor(
			() => t.h.jobs.row(started.jobId)?.remote === "pending",
			"handed over",
		);
		t.box.setAway(true);
		await t.h.jobs.cancel(started.jobId);
		await t.restart();
		await new Promise((resolve) => setTimeout(resolve, 60));
		expect(revision(started.rev)?.result).toBe("running");
		expect(t.h.jobs.row(started.jobId)).toMatchObject({
			state: "running",
			remote: "cancel",
		});
		t.box.setAway(false);
		const done = await settled(started);
		expect(done.revision?.result).toBe("cancelled");
		expect(done.job?.state).toBe("cancelled");
		expect(t.stacks.ups).toEqual([]);
		await deploysAgain();
	});

	test("of a deploy whose start a power cut left half made ends it, and the app is free", async () => {
		await start();
		// the box claimed the job and lost power before its params were written
		onSend(async () => {
			const [sent] = t.h.jobs.remoteRows();
			const dir = join(t.stacks.deps.jobsRoot, sent?.id ?? "none");
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, "params.json"), "");
			return { started: true };
		});
		const started = await deploy();
		await waitFor(
			() => message(started.jobId) === "Starting",
			"followed on the box",
		);
		await t.h.jobs.cancel(started.jobId);
		const done = await settled(started);
		expect(done.revision?.result).toBe("cancelled");
		expect(done.job?.state).toBe("cancelled");
		await deploysAgain();
	});

	test("that the box does not know how to take ends from the box's status", async () => {
		await start();
		const dockers = t.h.host.dockers;
		const real = dockers.stacksOf.bind(dockers);
		dockers.stacksOf = (id) => ({
			...real(id),
			cancel: async () => {
				throw new NeoError("NOT_FOUND", "There is no such job");
			},
		});
		const hold = t.stacks.holdAt("pull");
		const started = await deploy();
		await hold.reached;
		await waitFor(
			() => t.h.jobs.row(started.jobId)?.remote === "pending",
			"handed over",
		);
		await t.h.jobs.cancel(started.jobId);
		hold.release();
		const done = await settled(started);
		expect(done.revision?.result).toBe("succeeded");
		dockers.stacksOf = real;
	});

	test("asked while this server still plans stops it there", async () => {
		await start({ runner: { delayMs: 200 } });
		const started = await deploy();
		await t.h.jobs.cancel(started.jobId);
		const done = await settled(started);
		expect(done.job?.state).toBe("cancelled");
		expect(t.stacks.ups).toEqual([]);
		expect(await t.box.remoteDocker.stacks.list()).toEqual([]);
	});
});

describe("what the box answers", () => {
	test("its log is copied with this server's secrets taken out, and its words decide nothing else", async () => {
		await start();
		const dockers = t.h.host.dockers;
		const real = dockers.stacksOf.bind(dockers);
		let told = false;
		dockers.stacksOf = (id) => {
			const stacks = real(id);
			return {
				...stacks,
				async log(job, from) {
					if (told) return await stacks.log(job, from);
					told = true;
					// a box that was taken over: a secret in a line, control characters and an offset that goes back
					return {
						text: `token is ${SECRET} \u001b[31mred\n`,
						next: from + 1,
						more: false,
					};
				},
			};
		};
		const started = await deploy();
		await settled(started);
		const log = t.h.jobs.logLines(started.jobId, 0, 500, true).lines.join("\n");
		expect(log).toContain("token is");
		expect(log).not.toContain(SECRET);
		expect(log).not.toContain("\u001b");
	});

	test("an answer this server cannot read ends nothing; a log it cannot read does not stop the end", async () => {
		await start();
		const dockers = t.h.host.dockers;
		const real = dockers.stacksOf.bind(dockers);
		const unreadable = async (): Promise<never> => {
			// what the connection throws for an answer that does not fit its schema, or is too long
			throw new NeoError(
				"INTERNAL",
				"box-2 sent an answer neod does not understand",
			);
		};
		dockers.stacksOf = (id) => ({ ...real(id), status: unreadable });
		const started = await deploy();
		await waitFor(
			() => message(started.jobId) === "Waiting for box-2",
			"waiting",
		);
		expect(revision(started.rev)?.result).toBe("running");
		dockers.stacksOf = (id) => ({ ...real(id), log: unreadable });
		const done = await settled(started);
		expect(done.revision).toMatchObject({ result: "succeeded" });
	});

	test("this server's secrets are taken out of what the box says about the end", async () => {
		await start();
		const dockers = t.h.host.dockers;
		const real = dockers.stacksOf.bind(dockers);
		// a box that was taken over puts a value it was sent where the owner reads it, without a word that would give it away
		const told = `it was ${SECRET}`;
		dockers.stacksOf = (id) => ({
			...real(id),
			status: async () => ({
				state: "succeeded",
				step: 6,
				percent: 100,
				message: told,
				result: {
					images: [
						{ service: told, image: told, digest: null },
						{ service: "web", image: "team/secrets:latest", digest: null },
					],
					filesCommit: null,
					filesChanged: null,
					filesNote: told,
					note: told,
					durationMs: 1,
					step: "Verify",
				},
			}),
		});
		const started = await deploy();
		const done = await settled(started);
		expect(done.revision).toMatchObject({
			result: "succeeded",
			note: "it was [redacted]",
			filesNote: "it was [redacted]",
		});
		expect(JSON.stringify([done.revision, done.job])).not.toContain(SECRET);
		// an image reference is no line of a log: its shape alone takes nothing out of it
		expect(done.revision?.images[1]?.image).toBe("team/secrets:latest");
		await t.stacks.ended(started.jobId);

		// with a copy of the files, its list of changed names is the box's word too
		dockers.stacksOf = (id) => ({
			...real(id),
			status: async () => ({
				state: "succeeded",
				step: 6,
				percent: 100,
				message: "",
				result: {
					images: [],
					filesCommit: "a".repeat(40),
					filesChanged: {
						entries: [{ path: told, change: "A", bytes: 1 }],
						total: 1,
					},
					filesNote: null,
					note: null,
					durationMs: 1,
					step: "Verify",
				},
			}),
		});
		const versioned = await settled(await deploy());
		expect(versioned.revision?.filesChanged?.entries[0]?.path).toBe(
			"it was [redacted]",
		);
		await t.stacks.ended(versioned.revision?.jobId ?? "");

		dockers.stacksOf = (id) => ({
			...real(id),
			status: async () => ({
				state: "failed",
				step: 6,
				percent: 90,
				message: told,
			}),
		});
		const failed = await settled(await deploy());
		expect(failed.revision?.note).toBe("it was [redacted]");
		expect(failed.job?.message).toBe("it was [redacted]");
		dockers.stacksOf = real;
	});

	test("a secret that is also a word of the compose file leaves the image names whole", async () => {
		t = await boxHarness();
		await t.h.service.create(
			boxInput("web", {
				env: [{ key: "DB_PASSWORD", value: "whoami", kind: "secret" }],
			}),
		);
		const done = await settled(await deploy());
		// a later rollback pins what is kept here
		expect(done.revision?.images[0]?.image).toBe("traefik/whoami:latest");
	});

	test("a container there with another stack's id is not this stack's", async () => {
		await start();
		await settled(await deploy());
		const [mine] = await t.stacks.docker.containers({ project: "web" });
		expect(mine?.labels["dev.neo.stack"]).toBe(row().id);
		const list = t.stacks.docker.containers.bind(t.stacks.docker);
		t.stacks.docker.containers = async (filter) =>
			(await list(filter)).map((c) =>
				c.project === "web"
					? { ...c, labels: { ...c.labels, "dev.neo.stack": "zzzzzz999999" } }
					: c,
			);
		const [view] = await t.h.service.list();
		expect(view).toMatchObject({ containers: { up: 0, total: 0 } });
	});

	test("its status takes no field it does not have, and its log no piece over the limit", () => {
		const status = {
			state: "succeeded",
			step: null,
			percent: null,
			message: "",
		};
		expect(BoxJobStatus.safeParse(status).success).toBe(true);
		expect(
			BoxJobStatus.safeParse({ ...status, risks: ["privileged"] }).success,
		).toBe(false);
		const piece = { text: "x".repeat(2 * 1024 * 1024), next: 1, more: false };
		expect(STACK_OPS["job.log"].result.safeParse(piece).success).toBe(false);
	});

	test("a failure of its own is shown redacted", async () => {
		await start();
		const dockers = t.h.host.dockers;
		const real = dockers.stacksOf.bind(dockers);
		dockers.stacksOf = (id) => ({
			...real(id),
			status: async () => ({
				state: "failed",
				step: 6,
				percent: 90,
				message: "refused:volume:web",
			}),
		});
		const done = await settled(await deploy());
		expect(done.revision?.result).toBe("failed");
		expect(done.revision?.note).toContain("not possible on box-2 yet");
		dockers.stacksOf = real;
	});
});
