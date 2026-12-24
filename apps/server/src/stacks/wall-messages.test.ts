import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	type DockerDriver,
	type WallState,
	wallDeniedError,
	wallSetupError,
} from "@neo/host";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { StackRow } from "./store.js";
import {
	inlineInput,
	opId,
	SIMPLE_COMPOSE,
	type StackHarness,
	shownBy,
	stackHarness,
	waitFor,
} from "./test-support.js";

// What the limit on Compose says reaches the owner whole: in the revision, the log and the editor. Nothing replaces it
// with another line, cuts it, or reads it as something else.

let h: StackHarness;
let compose: DockerDriver["compose"];
let real: DockerDriver["compose"];
beforeEach(() => {
	h = stackHarness();
	compose = h.host.docker.compose;
	real = { ...compose };
});
afterEach(async () => {
	await h.close();
});

const BUILT =
	"services:\n  web:\n    image: local/built:1\n    build:\n      context: ./app\n      additional_contexts:\n        lib: /srv/shared-code\n    command: sleep 3600\n  api:\n    image: busybox:1.36\n    command: sleep 3600\n";
const LONG = `/srv/other/${"a-long-folder-name/".repeat(12)}file.env`;

async function over(jobId: string): Promise<void> {
	await h.jobs.ended(jobId);
	await waitFor(
		() => !h.service.busyByName().has(h.jobs.get(jobId)?.target ?? ""),
		"the stack to be idle",
	);
}

async function make(name: string, text = SIMPLE_COMPOSE): Promise<StackRow> {
	await h.service.create(inlineInput(name, { compose: text }));
	const row = h.service.store.byName(name) as StackRow;
	mkdirSync(join(h.dirs.projects, name, "app"), { recursive: true });
	writeFileSync(
		join(h.dirs.projects, name, "app", "Dockerfile"),
		"FROM busybox\n",
	);
	return row;
}

async function deploy(name: string) {
	const { jobId } = await h.service.deploy({
		name,
		opId: opId(),
		acknowledge: [],
		shown: await shownBy(h.service, name),
	});
	await over(jobId);
	const row = h.service.store.byName(name) as StackRow;
	const log = join(h.dirs.jobs, jobId, "log");
	return {
		revision: h.service.store.revision(row.id, h.service.store.maxRev(row.id)),
		log: existsSync(log) ? readFileSync(log, "utf8").split("\n") : [],
	};
}

describe("a deploy", () => {
	test("a refused `up` is the revision's note, not a line of Compose's output", async () => {
		await make("blog");
		const refused = wallDeniedError({ path: LONG });
		compose.up = async (_p, opts) => {
			opts.onLine(" Network blog_default  Creating");
			opts.onLine("Error: something else went wrong");
			throw refused;
		};
		const { revision } = await deploy("blog");
		expect(revision?.result).toBe("failed");
		expect(revision?.note).toBe(refused.message);
		expect(revision?.jobId && h.jobs.get(revision.jobId)?.message).toBe(
			refused.message,
		);
	});

	test("a refused pull is not passed over as `built instead`", async () => {
		await make("blog", BUILT);
		const refused = wallDeniedError({ path: "/srv/x/y.env" });
		compose.pull = async () => {
			throw refused;
		};
		let started = false;
		compose.up = async () => {
			started = true;
		};
		const { revision, log } = await deploy("blog");
		expect(revision?.note).toBe(refused.message);
		expect(started).toBe(false);
		expect(log.join("\n")).not.toContain("is built instead");
	});

	test("`up` is given what the build sections of the approved model name", async () => {
		await make("blog", BUILT);
		let builds: unknown;
		compose.up = async (p, opts) => {
			builds = opts.builds;
			await real.up(p, opts);
		};
		await deploy("blog");
		expect(builds).toMatchObject({
			read: expect.arrayContaining(["/srv/shared-code"]),
			write: [],
			refused: [],
		});
	});

	test.each([
		[
			{ on: true } satisfies WallState,
			"Compose may open only this stack's own folder and what it needs to run",
		],
		[
			{ on: false, why: "kernel" } satisfies WallState,
			"Compose runs without its second protection: this server's kernel has no Landlock, or it is switched off at boot",
		],
	])(
		"says once in its log whether Compose is limited (%o)",
		async (state, line) => {
			await make("blog");
			h.host.docker.wall = async () => state;
			const { log, revision } = await deploy("blog");
			expect(revision?.result).toBe("succeeded");
			expect(log.filter((l) => l === line)).toHaveLength(1);
		},
	);

	test("without an answer about the limit it says nothing and goes on", async () => {
		await make("blog");
		h.host.docker.wall = async () => {
			throw new Error("no answer");
		};
		const { log, revision } = await deploy("blog");
		expect(revision?.result).toBe("succeeded");
		expect(log.join("\n")).not.toMatch(/Compose may open|second protection/);
	});
});

describe("an action", () => {
	test("says the whole sentence", async () => {
		await make("blog");
		await deploy("blog");
		const refused = wallDeniedError({ path: LONG.repeat(3) });
		compose.action = async () => {
			throw refused;
		};
		const { jobId } = await h.service.action({
			name: "blog",
			action: "stop",
			opId: opId(),
		});
		await over(jobId);
		expect(h.jobs.get(jobId)?.message).toContain(
			"Put the file into the stack's folder and change the path.",
		);
	});
});

describe("the editor's check", () => {
	test("shows the sentence whole, with secret values hidden", async () => {
		const secret = "neo-t-secret-value-1";
		await make("blog");
		h.service.env.set("blog", "S", "secret", secret);
		compose.config = async () => {
			throw wallDeniedError({ path: `${LONG}/${secret}/x.env` });
		};
		const check = await h.service.validate({
			name: "blog",
			text: SIMPLE_COMPOSE,
		});
		expect(check.ok).toBe(false);
		const [issue] = check.issues;
		expect(issue?.code).toBe("refused-path");
		expect(issue?.message).toContain(
			"Put the file into the stack's folder and change the path.",
		);
		expect(JSON.stringify(check)).not.toContain(secret);
	});

	test("a call that could not be limited is not read as a variable that is missing", async () => {
		const unlimited = wallSetupError("adding landlock rule failed");
		compose.config = async (p, opts) => {
			if (p.files.some((f) => f.endsWith("paths.json"))) throw unlimited;
			return real.config(p, opts);
		};
		const check = await h.service.validate({
			name: "fresh",
			text: "services:\n  web:\n    image: busybox:1.36\n    env_file: ./${F:-app.env}\n",
		});
		expect(check.issues.map((i) => i.message)).toEqual([unlimited.message]);
	});
});
