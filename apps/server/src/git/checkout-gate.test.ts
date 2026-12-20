import { createHmac } from "node:crypto";
import {
	existsSync,
	lstatSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { stackLayout } from "../stacks/layout.js";
import {
	inlineInput,
	opId,
	type StackHarness,
	stackHarness,
	waitFor,
} from "../stacks/test-support.js";
import { DeployKeys } from "./deploy-key.js";
import { createGitPrepare, createGitRestore } from "./prepare.js";
import { GitStacks } from "./service.js";
import type { GitSource } from "./source.js";
import { git as gitIn, TestRepo } from "./test-repo.js";

// G1-6 C-5: the deploy job with the real git (a local repository stands in for the server) and the mock Docker
// driver. The project folder, where the running containers' binds point, only ever holds a commit that passed the gate
// or the deployed one.

const APP = `services:\n  web:\n    image: busybox:1.36\n    command: sleep 3600\n    volumes:\n      - ./app:/app\n`;
const PRIVILEGED = `${APP}    privileged: true\n`;

let h: StackHarness;
let repo: TestRepo;
let stacks: GitStacks;
/** project folder -> git directory (in the state folder, G1-6b) */
const gitDirOf = new Map<string, string>();

beforeEach(() => {
	// built lazily: the job asks for them when it runs, after `h` and `repo` are set
	const roots = () => h.service.roots;
	h = stackHarness({
		jobDeps: {
			git: (row, ctx, target) =>
				createGitPrepare({
					db: h.db,
					secrets: h.secrets,
					roots: roots(),
					clock: () => h.now.value,
					tmpDir: h.dirs.tmp,
					source: {
						exec: repo.exec(),
						pin: { resolve: async () => ["203.0.113.9"], own: [] },
					},
				})(row, ctx, target),
			gitRestore: (row, ctx, commit) =>
				createGitRestore({ roots: roots(), exec: repo.exec() })(
					row,
					ctx,
					commit,
				),
		},
	});
	repo = new TestRepo(join(h.dirs.base, "server"));
	stacks = new GitStacks({
		db: h.db,
		stacks: h.service,
		secrets: h.secrets,
		keys: new DeployKeys(
			h.db,
			h.secrets,
			() => h.now.value,
			() => h.dirs.tmp,
		),
		source: {
			head: async () => gitIn(repo.bare, "rev-parse", "main"),
		} as unknown as GitSource,
		clock: () => h.now.value,
		hooksHostname: () => "hooks.example.test",
	});
	stacks.attach();
});
afterEach(async () => {
	await h.close();
});

async function gitStack(name: string) {
	await h.service.create(
		inlineInput(name, {
			source: {
				kind: "git",
				url: "https://git.example.test/me/app",
				branch: "main",
				composePath: "compose.yaml",
				auth: "none",
				allowLan: false,
			},
			compose: undefined,
		}),
	);
	const row = h.service.store.byName(name);
	if (!row) throw new Error("not created");
	h.service.store.update(
		row.id,
		{ autoDeploy: { mode: "webhook", pollMinutes: 5 } },
		0,
	);
	h.secrets.put(`stack/${row.id}/webhook-secret`, "the-secret");
	const layout = stackLayout(h.service.roots, row);
	gitDirOf.set(layout.projectDir, layout.gitDir as string);
	return { row, dir: layout.projectDir };
}

/** A signed GitHub push to main, as the ingress hands it over. */
async function push(name: string) {
	const row = h.service.store.byName(name);
	const body = Buffer.from(
		JSON.stringify({ ref: "refs/heads/main", after: "0".repeat(40) }),
	);
	const answer = await stacks.handleHook(
		stacks.row(row?.id ?? "")?.hookId ?? "",
		{
			"x-hub-signature-256": `sha256=${createHmac("sha256", "the-secret").update(body).digest("hex")}`,
		},
		body,
	);
	expect(answer.body).toEqual({ result: "queued" });
}

const settled = (id: string, rev: number) =>
	waitFor(() => {
		const r = h.service.store.revision(id, rev)?.result;
		return r !== undefined && r !== "running";
	}, `revision ${rev}`);
const revision = (id: string, rev: number) => h.service.store.revision(id, rev);

/** What a container that binds ./app sees after its next start, and the commit the folder holds. */
function folder(dir: string) {
	return {
		head: gitIn(dir, `--git-dir=${gitDirOf.get(dir)}`, "rev-parse", "HEAD"),
		appIsDir: lstatSync(join(dir, "app")).isDirectory(),
		index: readFileSync(join(dir, "app", "index.html"), "utf8"),
	};
}

async function deployedAt(name: string) {
	const c1 = repo.commit({ "compose.yaml": APP, "app/index.html": "one" });
	const { row, dir } = await gitStack(name);
	await push(name);
	await settled(row.id, 1);
	expect(revision(row.id, 1)).toMatchObject({
		result: "succeeded",
		commit: c1,
	});
	expect(folder(dir)).toEqual({ head: c1, appIsDir: true, index: "one" });
	return { row, dir, c1 };
}

describe("G1-6 C-5: the project folder of a git stack", () => {
	test("a webhook push that turns ./app into a link to /etc is refused and the folder keeps the deployed commit", async () => {
		const { row, dir, c1 } = await deployedAt("linked");
		repo.commit({ app: { link: "/etc" } });
		await push("linked");
		await settled(row.id, 2);
		expect(revision(row.id, 2)).toMatchObject({ result: "failed" });
		expect(revision(row.id, 2)?.note).toMatch(
			/link app -> \/etc that leaves the repository/,
		);
		expect(folder(dir)).toEqual({ head: c1, appIsDir: true, index: "one" });
		expect(h.service.store.byName("linked")?.deployedRev).toBe(1);
	});

	test("a webhook push that needs approval leaves the deployed commit in the folder; the approval checks the new one out", async () => {
		const { row, dir, c1 } = await deployedAt("waits");
		// a link that stays inside is allowed, but this commit also adds privileged: it waits
		const c2 = repo.commit({
			"compose.yaml": PRIVILEGED,
			app: { link: "www" },
			"www/index.html": "two",
		});
		await push("waits");
		await settled(row.id, 2);
		expect(revision(row.id, 2)?.result).toBe("needs-approval");
		expect(folder(dir)).toEqual({ head: c1, appIsDir: true, index: "one" });
		expect(existsSync(join(dir, "www"))).toBe(false);
		const running = await h.host.docker.containers({ project: "waits" });
		expect(running.map((c) => c.state)).toEqual(["running"]);
		await h.service.approve({
			name: "waits",
			opId: opId(),
			acknowledge: ["privileged", "bind_outside_roots"],
			token: h.service.store.byName("waits")?.approval?.token ?? "",
		});
		await settled(row.id, 3);
		expect(revision(row.id, 3)).toMatchObject({
			result: "succeeded",
			commit: c2,
		});
		expect(folder(dir)).toEqual({ head: c2, appIsDir: false, index: "two" });
	});

	test("Pull now and a plain Deploy that stop at the gate put the folder back too", async () => {
		const { row, dir, c1 } = await deployedAt("pulled");
		repo.commit({ "compose.yaml": PRIVILEGED, "app/index.html": "two" });
		const pulled = await stacks.pullNow("pulled");
		expect(pulled.jobId).not.toBeNull();
		await settled(row.id, 2);
		expect(revision(row.id, 2)?.result).toBe("needs-approval");
		expect(folder(dir)).toEqual({ head: c1, appIsDir: true, index: "one" });
		await h.service.deploy({
			name: "pulled",
			opId: opId(),
			acknowledge: ["privileged"],
		});
		await settled(row.id, 3);
		expect(revision(row.id, 3)?.result).toBe("needs-approval");
		expect(folder(dir)).toEqual({ head: c1, appIsDir: true, index: "one" });
	});

	test("a failed up puts the deployed commit back; the frozen model and the folder agree", async () => {
		const { row, dir, c1 } = await deployedAt("failer");
		repo.commit({ "app/index.html": "two" });
		const compose = h.host.docker.compose;
		const realUp = compose.up.bind(compose);
		compose.up = async () => {
			throw new Error("container failer-web-1 is unhealthy");
		};
		try {
			await push("failer");
			await settled(row.id, 2);
		} finally {
			compose.up = realUp;
		}
		expect(revision(row.id, 2)).toMatchObject({ result: "failed" });
		expect(revision(row.id, 2)?.note).toMatch(/unhealthy/);
		expect(folder(dir)).toEqual({ head: c1, appIsDir: true, index: "one" });
	});

	test("a first deploy that waits for approval leaves no file of the commit in the folder", async () => {
		repo.commit({ "compose.yaml": PRIVILEGED, "app/index.html": "one" });
		const { row, dir } = await gitStack("first");
		await push("first");
		await settled(row.id, 1);
		expect(revision(row.id, 1)?.result).toBe("needs-approval");
		expect(readdirSync(dir)).toEqual([]);
		await h.service.approve({
			name: "first",
			opId: opId(),
			acknowledge: ["privileged"],
			token: h.service.store.byName("first")?.approval?.token ?? "",
		});
		await settled(row.id, 2);
		expect(revision(row.id, 2)?.result).toBe("succeeded");
		expect(readFileSync(join(dir, "app", "index.html"), "utf8")).toBe("one");
	});

	test("G1-7 I-15: verify fails after the renames; the next stop puts back the commit of the model that runs, not the deployed revision's", async () => {
		const { row, dir } = await deployedAt("verify");
		const c2 = repo.commit({ "app/index.html": "two" });
		const compose = h.host.docker.compose;
		const realPs = compose.ps.bind(compose);
		compose.ps = async () => [];
		try {
			await push("verify");
			await settled(row.id, 2);
		} finally {
			compose.ps = realPs;
		}
		expect(revision(row.id, 2)?.result).toBe("failed");
		expect(h.service.store.byName("verify")?.deployedRev).toBe(1);
		expect(folder(dir)).toEqual({ head: c2, appIsDir: true, index: "two" });
		repo.commit({ "compose.yaml": PRIVILEGED, "app/index.html": "three" });
		await push("verify");
		await settled(row.id, 3);
		expect(revision(row.id, 3)?.result).toBe("needs-approval");
		expect(folder(dir)).toEqual({ head: c2, appIsDir: true, index: "two" });
	});

	test("G1-7 I-15: an up that recreated containers from the new model and then failed keeps the new commit with them", async () => {
		const { row, dir } = await deployedAt("partly");
		// a changed command: `up` recreates the container (a new id)
		const c2 = repo.commit({
			"compose.yaml": APP.replace("sleep 3600", "sleep 3601"),
			"app/index.html": "two",
		});
		const compose = h.host.docker.compose;
		const realUp = compose.up.bind(compose);
		compose.up = async (project, opts) => {
			await realUp(project, opts);
			throw new Error("container partly-web-1 is unhealthy");
		};
		try {
			await push("partly");
			await settled(row.id, 2);
		} finally {
			compose.up = realUp;
		}
		expect(revision(row.id, 2)?.result).toBe("failed");
		expect(folder(dir)).toEqual({ head: c2, appIsDir: true, index: "two" });
		repo.commit({ "compose.yaml": PRIVILEGED });
		await push("partly");
		await settled(row.id, 3);
		expect(revision(row.id, 3)?.result).toBe("needs-approval");
		expect(folder(dir)).toEqual({ head: c2, appIsDir: true, index: "two" });
	});

	test("G1-8 I-17: an up that fails before it made any container puts the folder back, though the old containers carry the next model's label", async () => {
		const { row, dir, c1 } = await deployedAt("untouched");
		const layout = stackLayout(h.service.roots, row);
		expect(readFileSync(layout.runningCommit, "utf8")).toBe(`${c1}\n`);
		repo.commit({
			"compose.yaml": APP.replace("sleep 3600", "sleep 3601"),
			"app/index.html": "two",
		});
		const docker = h.host.docker;
		const compose = docker.compose;
		const realUp = compose.up.bind(compose);
		const realList = docker.containers.bind(docker);
		compose.up = async () => {
			throw new Error("failed to resolve reference busybox:1.37");
		};
		// what Compose left on the container the first deploy made: it ran `up` from frozen.next.json
		docker.containers = async (q) =>
			(await realList(q)).map((c) => ({
				...c,
				labels: {
					...c.labels,
					"com.docker.compose.project.config_files": `${layout.frozenNext},${layout.overrideNext}`,
				},
			}));
		try {
			await push("untouched");
			await settled(row.id, 2);
		} finally {
			compose.up = realUp;
			docker.containers = realList;
		}
		expect(revision(row.id, 2)?.result).toBe("failed");
		expect(folder(dir)).toEqual({ head: c1, appIsDir: true, index: "one" });
		expect(readFileSync(layout.runningCommit, "utf8")).toBe(`${c1}\n`);
	});

	test("G1-8 m-28: a crash between the renames and running.commit is settled at the next deploy", async () => {
		const { row, dir, c1 } = await deployedAt("crashed");
		const layout = stackLayout(h.service.roots, row);
		const c2 = repo.commit({ "app/index.html": "two" });
		await push("crashed");
		await settled(row.id, 2);
		expect(revision(row.id, 2)?.result).toBe("succeeded");
		// as a hard kill after `frozen.next.json` was renamed in leaves it
		writeFileSync(layout.runningCommit, `${c1}\n`);
		writeFileSync(layout.runningCommitNext, `${c2}\n`);
		repo.commit({ "compose.yaml": PRIVILEGED, "app/index.html": "three" });
		await push("crashed");
		await settled(row.id, 3);
		expect(revision(row.id, 3)?.result).toBe("needs-approval");
		expect(folder(dir)).toEqual({ head: c2, appIsDir: true, index: "two" });
		expect(readFileSync(layout.runningCommit, "utf8")).toBe(`${c2}\n`);
		expect(existsSync(layout.runningCommitNext)).toBe(false);
	});

	test("m-32: an empty or torn running.next.commit is dropped, the commit on record stays and the folder goes back to it", async () => {
		const { row, dir, c1 } = await deployedAt("torn");
		const layout = stackLayout(h.service.roots, row);
		expect(readFileSync(layout.runningCommit, "utf8")).toBe(`${c1}\n`);
		let rev = 1;
		for (const torn of ["", "\n", "abc123\n", `${c1.slice(0, 39)}\n`]) {
			rev += 1;
			writeFileSync(layout.runningCommitNext, torn);
			repo.commit({
				"compose.yaml": PRIVILEGED,
				"app/index.html": `torn ${rev}`,
			});
			await push("torn");
			await settled(row.id, rev);
			expect(revision(row.id, rev)?.result).toBe("needs-approval");
			expect(existsSync(layout.runningCommitNext)).toBe(false);
			expect(readFileSync(layout.runningCommit, "utf8")).toBe(`${c1}\n`);
			expect(folder(dir).head).toBe(c1);
		}
	});
});
