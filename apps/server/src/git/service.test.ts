import { createHmac } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { stackGit, webhookDelivery } from "../db/schema.js";
import type { GitPrepare } from "../stacks/job-deps.js";
import { stackLayout } from "../stacks/layout.js";
import {
	inlineInput,
	opId,
	SIMPLE_COMPOSE,
	type StackHarness,
	stackHarness,
	waitFor,
} from "../stacks/test-support.js";
import { DeployKeys } from "./deploy-key.js";
import { GitStacks } from "./service.js";
import type { GitSource } from "./source.js";

const C1 = "1".repeat(40);
const C2 = "2".repeat(40);
const PRIVILEGED = `${SIMPLE_COMPOSE}    privileged: true\n`;

let h: StackHarness;
let git: GitStacks;
let head: string;
let headError: string | null;
/** What the next checkout puts in the compose file. */
let composeAt: Record<string, string>;
const sourceCalls: string[] = [];
/** What `testAccess` of the source was asked for. */
const tested: unknown[] = [];

/** A checkout that writes the compose file of the commit it was asked for (or of the head). */
const prepare: GitPrepare = async (row, _ctx, target) => {
	const commit = target.commit ?? head;
	const layout = stackLayout(h.service.roots, row);
	mkdirSync(layout.projectDir, { recursive: true });
	writeFileSync(layout.composeFile, composeAt[commit] ?? SIMPLE_COMPOSE);
	sourceCalls.push(`prepare ${commit.slice(0, 1)}`);
	return { commit };
};

beforeEach(() => {
	head = C1;
	headError = null;
	composeAt = {};
	sourceCalls.length = 0;
	h = stackHarness({ jobDeps: { git: prepare } });
	const keys = new DeployKeys(
		h.db,
		h.secrets,
		() => h.now.value,
		() => h.dirs.tmp,
	);
	const source = {
		head: async () => {
			sourceCalls.push("head");
			if (headError) throw new Error(headError);
			return head;
		},
		testAccess: async (spec: unknown) => {
			tested.push(spec);
			return { ok: true, head, error: null };
		},
	} as unknown as GitSource;
	git = new GitStacks({
		db: h.db,
		stacks: h.service,
		secrets: h.secrets,
		keys,
		source,
		clock: () => h.now.value,
		hooksHostname: () => "hooks.example.test",
	});
	git.attach();
});
afterEach(async () => {
	await h.close();
});

async function makeGitStack(
	name: string,
	auth: "deployKey" | "none" = "deployKey",
) {
	await h.service.create(
		inlineInput(name, {
			source: {
				kind: "git",
				url:
					auth === "none"
						? "https://example.test/me/app"
						: "ssh://git@git.example.test/me/app.git",
				branch: "main",
				composePath: "compose.yaml",
				auth,
				allowLan: true,
			},
			compose: undefined,
		}),
	);
	const row = h.service.store.byName(name);
	if (!row) throw new Error("not created");
	return row;
}

const sign = (raw: Buffer, secret: string) =>
	`sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`;
const push = (ref = "refs/heads/main") =>
	Buffer.from(JSON.stringify({ ref, after: C2 }));

async function hook(
	name: string,
	over: Partial<{ ref: string; delivery: string; secret: string }> = {},
) {
	const row = h.service.store.byName(name);
	const g = git.row(row?.id ?? "");
	const body = push(over.ref);
	const secretValue = over.secret ?? "the-secret";
	return git.handleHook(
		g?.hookId ?? "x".repeat(22),
		{
			"x-hub-signature-256": sign(body, secretValue),
			...(over.delivery ? { "x-github-delivery": over.delivery } : {}),
		},
		body,
	);
}

async function webhookStack(name: string) {
	const row = await makeGitStack(name);
	h.service.store.update(
		row.id,
		{ autoDeploy: { mode: "webhook", pollMinutes: 5 } },
		0,
	);
	// a known secret, as regenerateWebhookSecret would have stored it
	h.secrets.put(`stack/${row.id}/webhook-secret`, "the-secret");
	return row;
}

describe("creating a git stack", () => {
	test("makes the row, the project folder and a deploy key; the detail shows key, webhook and poll", async () => {
		const row = await makeGitStack("app");
		const g = git.row(row.id);
		expect(g?.hookId).toMatch(/^[A-Za-z0-9_-]{22}$/);
		expect(g?.deployKeyPublic).toMatch(/^ssh-ed25519 /);
		expect(existsSync(stackLayout(h.service.roots, row).projectDir)).toBe(true);
		const detail = await h.service.get("app");
		expect(detail?.deployKey?.fingerprint).toMatch(/^SHA256:/);
		expect(detail?.webhook).toEqual({
			url: `https://hooks.example.test/hooks/git/${g?.hookId}`,
			lastDelivery: null,
		});
		expect(detail?.poll).toEqual({ lastCheck: null, error: null });
	});

	const withDraft = (name: string, gitDraftId: string) =>
		h.service.create({
			...inlineInput(name, {
				source: {
					kind: "git",
					url: "ssh://git@git.example.test/me/app.git",
					branch: "main",
					composePath: "compose.yaml",
					auth: "deployKey",
					allowLan: true,
				},
				compose: undefined,
			}),
			gitDraftId,
		});

	test("the wizard's draft key becomes the stack's key", async () => {
		const keys = new DeployKeys(h.db, h.secrets, () => h.now.value);
		const mine = git.deployKey({});
		const other = git.deployKey({});
		expect(other.draftId).not.toBe(mine.draftId);
		const row = await (async () => {
			await h.service.create({
				...inlineInput("withdraft", {
					source: {
						kind: "git",
						url: "ssh://git@git.example.test/me/app.git",
						branch: "main",
						composePath: "compose.yaml",
						auth: "deployKey",
						allowLan: true,
					},
					compose: undefined,
				}),
				gitDraftId: mine.draftId,
			});
			return h.service.store.byName("withdraft");
		})();
		expect(git.row(row?.id ?? "")?.deployKeyFp).toBe(mine.fingerprint);
		expect(keys.hasPrivate({ kind: "draft", draftId: mine.draftId })).toBe(
			false,
		);
	});

	test("a create without a draft id makes a key of its own: the key of an open setup stays with it", async () => {
		const open = git.deployKey({ draftId: "open-wizard-aaaaaaa" });
		// the Assistant or an MCP client creates a git stack meanwhile
		await makeGitStack("assistant");
		const theirs = (await h.service.get("assistant"))?.deployKey;
		expect(theirs?.fingerprint).toMatch(/^SHA256:/);
		expect(theirs?.fingerprint).not.toBe(open.fingerprint);
		await withDraft("wizard", open.draftId);
		expect((await h.service.get("wizard"))?.deployKey?.fingerprint).toBe(
			open.fingerprint,
		);
	});

	test("one setup has one key: the id the wizard chose gives the same key every time", () => {
		const first = git.deployKey({ draftId: "setup-one-aaaaaaaa" });
		git.deployKey({ draftId: "setup-two-bbbbbbbb" });
		expect(git.deployKey({ draftId: "setup-one-aaaaaaaa" })).toEqual(first);
	});

	test("a given draft id that is gone is refused; no other draft is taken in its place", async () => {
		const keys = new DeployKeys(h.db, h.secrets, () => h.now.value);
		const mine = git.deployKey({ draftId: "cancelled-aaaaaaaa" });
		const other = git.deployKey({ draftId: "still-open-bbbbbbbb" });
		git.dropDraftKey({ draftId: mine.draftId });
		expect(keys.hasPrivate({ kind: "draft", draftId: mine.draftId })).toBe(
			false,
		);
		expect(h.secrets.list(`draft/${mine.draftId}/`)).toEqual([]);

		await expect(withDraft("late", mine.draftId)).rejects.toMatchObject({
			code: "INVALID",
			message: expect.stringMatching(/deploy key/),
		});
		expect(h.service.store.byName("late")).toBeNull();
		expect(keys.hasPrivate({ kind: "draft", draftId: other.draftId })).toBe(
			true,
		);
	});

	test("after the refusal nothing blocks the name: the key shown again is taken", async () => {
		const mine = git.deployKey({ draftId: "swept-away-aaaaaaaa" });
		git.dropDraftKey({ draftId: mine.draftId });
		await expect(withDraft("rec", mine.draftId)).rejects.toMatchObject({
			code: "INVALID",
		});
		expect(existsSync(join(h.dirs.projects, "rec"))).toBe(false);

		// what the message tells the owner to do: back to Source (the same id), then create again
		const again = git.deployKey({ draftId: mine.draftId });
		await withDraft("rec", again.draftId);
		expect((await h.service.get("rec"))?.deployKey?.fingerprint).toBe(
			again.fingerprint,
		);
	});

	test("a refusal removes no folder that was there before", async () => {
		await makeGitStack("kept", "none");
		const row = h.service.store.byName("kept");
		if (!row) throw new Error("not created");
		const dir = stackLayout(h.service.roots, row).projectDir;
		await expect(
			Promise.resolve(
				h.service.createSteps?.(
					{ ...row, source: { ...row.source, auth: "deployKey" } as never },
					{ ...inlineInput("kept"), gitDraftId: "never-made-aaaaaaaa" },
				),
			),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(existsSync(dir)).toBe(true);
	});

	test("testing access uses the key of the given draft, not the newest one", async () => {
		const mine = git.deployKey({ draftId: "tested-aaaaaaaaaaa" });
		git.deployKey({ draftId: "newest-bbbbbbbbbbb" });
		await git.testAccess({
			url: "ssh://git@git.example.test/me/app.git",
			branch: "main",
			auth: "deployKey",
			allowLan: true,
			draftId: mine.draftId,
		});
		expect(tested.at(-1)).toMatchObject({
			owner: { kind: "draft", draftId: mine.draftId },
		});
	});

	test("a public repository has no deploy key", async () => {
		const row = await makeGitStack("pub", "none");
		expect(git.row(row.id)?.deployKeyPublic).toBeNull();
	});

	test("a non-git stack has no git detail", async () => {
		await h.service.create(inlineInput("plain"));
		expect(await h.service.get("plain")).toMatchObject({
			webhook: null,
			poll: null,
			deployKey: null,
		});
	});

	test("deleting the stack removes its git rows and delivery ids", async () => {
		const row = await webhookStack("gone");
		const hookId = git.row(row.id)?.hookId ?? "";
		h.db
			.insert(webhookDelivery)
			.values({ hookId, deliveryId: "d", at: 1 })
			.run();
		const { jobId } = await h.service.delete({
			name: "gone",
			confirm: "gone",
			removeVolumes: false,
			removeProjectDir: true,
			opId: opId(),
		});
		await h.jobs.ended(jobId);
		await waitFor(
			() => !h.service.store.byName("gone"),
			"the stack to be removed",
		);
		expect(h.db.select().from(stackGit).all()).toEqual([]);
		expect(h.db.select().from(webhookDelivery).all()).toEqual([]);
	});
});

describe("webhook", () => {
	test("a verified push to the branch queues a deploy, and the job deploys the head (the payload's commit is not used)", async () => {
		const row = await webhookStack("hooked");
		const answer = await hook("hooked", { delivery: "d-1" });
		expect(answer).toMatchObject({ status: 202, body: { result: "queued" } });
		await waitFor(
			() => h.service.store.revision(row.id, 1)?.result === "succeeded",
			"the webhook deploy",
		);
		expect(h.service.store.revision(row.id, 1)).toMatchObject({
			trigger: "webhook",
			commit: C1,
		});
		expect(sourceCalls).toContain("prepare 1");
		expect(git.row(row.id)?.lastDeliveryAt).toBe(h.now.value);
	});

	test("an unknown hook id, a bad signature and a stack without a secret give the same 401", async () => {
		const row = await webhookStack("quiet");
		const unknown = await git.handleHook(
			"u".repeat(22),
			{ "x-hub-signature-256": sign(push(), "the-secret") },
			push(),
		);
		const bad = await hook("quiet", { secret: "wrong" });
		h.secrets.delete(`stack/${row.id}/webhook-secret`);
		const none = await hook("quiet");
		for (const a of [unknown, bad, none]) {
			expect(a.status).toBe(401);
			expect(a.body).toEqual({ error: "invalid signature" });
		}
		expect(unknown.refused).toBe("unknown-hook");
		expect(bad.refused).toBe("bad-signature");
		expect(none.refused).toBe("no-secret");
		expect(unknown.hookId).toBeNull();
		expect(await h.service.store.latestRevision(row.id)).toBeFalsy();
	});

	test("signing with the built-in dummy secret does not open an unknown hook id", async () => {
		const body = push();
		const answer = await git.handleHook(
			"u".repeat(22),
			{
				"x-hub-signature-256": sign(
					body,
					"neo-webhook-dummy-secret-for-unknown-hook-ids",
				),
			},
			body,
		);
		expect(answer.status).toBe(401);
	});

	test("a hook id that is not 22 url-safe characters is unknown and never reaches the audit as a target", async () => {
		const answer = await git.handleHook("a'; drop table--", {}, push());
		expect(answer).toMatchObject({
			status: 401,
			refused: "unknown-hook",
			hookId: null,
		});
	});

	test("the same delivery id twice deploys once", async () => {
		const row = await webhookStack("twice");
		expect((await hook("twice", { delivery: "same" })).body.result).toBe(
			"queued",
		);
		await waitFor(
			() => h.service.store.revision(row.id, 1)?.result === "succeeded",
			"first deploy",
		);
		expect((await hook("twice", { delivery: "same" })).body.result).toBe(
			"duplicate",
		);
		expect(h.service.store.maxRev(row.id)).toBe(1);
	});

	test("a push to another branch is ignored; so is a webhook for a stack not in webhook mode", async () => {
		const row = await webhookStack("branchy");
		expect(
			(await hook("branchy", { ref: "refs/heads/other", delivery: "b1" })).body
				.result,
		).toBe("ignored: branch");
		expect(
			(await hook("branchy", { ref: "refs/tags/v1", delivery: "b2" })).body
				.result,
		).toBe("ignored: branch");
		h.service.store.update(
			row.id,
			{ autoDeploy: { mode: "manual", pollMinutes: 5 } },
			0,
		);
		expect((await hook("branchy", { delivery: "b3" })).status).toBe(202);
		expect((await hook("branchy", { delivery: "b4" })).body.result).toMatch(
			/^ignored/,
		);
		expect(h.service.store.maxRev(row.id)).toBe(0);
	});

	test("a GitHub ping answers pong after the signature held", async () => {
		await webhookStack("pinged");
		const row = h.service.store.byName("pinged");
		const body = Buffer.from("{}");
		const answer = await git.handleHook(
			git.row(row?.id ?? "")?.hookId ?? "",
			{
				"x-hub-signature-256": sign(body, "the-secret"),
				"x-github-event": "ping",
			},
			body,
		);
		expect(answer).toMatchObject({ status: 200, body: { result: "pong" } });
	});

	test("a push while the stack deploys is remembered and deployed afterwards", async () => {
		const row = await webhookStack("busy");
		await hook("busy", { delivery: "e1" });
		await hook("busy", { delivery: "e2" });
		await waitFor(
			() =>
				h.service.store.maxRev(row.id) === 2 &&
				h.service.store.revision(row.id, 2)?.result !== "running",
			"both deploys",
		);
		expect(h.service.store.maxRev(row.id)).toBeLessThanOrEqual(2);
	});

	test("regenerateWebhookSecret returns the secret once, the url from the hooks hostname, and the old secret stops working", async () => {
		const row = await webhookStack("regen");
		const first = git.regenerateWebhookSecret("regen");
		expect(first.url).toBe(
			`https://hooks.example.test/hooks/git/${git.row(row.id)?.hookId}`,
		);
		expect(first.secret).toHaveLength(43);
		expect(
			(await hook("regen", { secret: "the-secret", delivery: "r1" })).status,
		).toBe(401);
		expect(
			(await hook("regen", { secret: first.secret, delivery: "r2" })).status,
		).toBe(202);
		const second = git.regenerateWebhookSecret("regen");
		expect(second.secret).not.toBe(first.secret);
		expect(
			(await hook("regen", { secret: first.secret, delivery: "r3" })).status,
		).toBe(401);
	});
});

describe("poll", () => {
	async function pollStack(name: string) {
		const row = await makeGitStack(name);
		h.service.store.update(
			row.id,
			{ autoDeploy: { mode: "poll", pollMinutes: 1 } },
			0,
		);
		return row;
	}

	test("a new head is deployed once, even when the deploy fails, until the branch moves again", async () => {
		const row = await pollStack("polled");
		composeAt[C1] = PRIVILEGED;
		// r1: C1 with privileged. A plain deploy of a git stack waits for the owner to approve that commit (I-8).
		await h.service.deploy({
			name: "polled",
			opId: opId(),
			acknowledge: ["privileged"],
		});
		await waitFor(
			() => h.service.store.revision(row.id, 1)?.result === "needs-approval",
			"first deploy waits",
		);
		await h.service.approve({
			name: "polled",
			opId: opId(),
			acknowledge: ["privileged"],
			token: h.service.store.byName("polled")?.approval?.token ?? "",
		});
		await waitFor(
			() => h.service.store.revision(row.id, 2)?.result === "succeeded",
			"first deploy",
		);
		const same = await git.check("polled");
		expect(same).toEqual({ head: C1, deployed: false });
		head = C2;
		composeAt[C2] = SIMPLE_COMPOSE;
		expect(await git.check("polled")).toEqual({ head: C2, deployed: true });
		await waitFor(
			() => h.service.store.revision(row.id, 3)?.result === "succeeded",
			"poll deploy",
		);
		expect(h.service.store.revision(row.id, 3)).toMatchObject({
			trigger: "poll",
			commit: C2,
		});
		expect(await git.check("polled")).toEqual({ head: C2, deployed: false });
	});

	test("a poll deploy whose commit adds privileged ends needs-approval and keeps the old containers", async () => {
		const row = await pollStack("careful");
		await h.service.deploy({ name: "careful", opId: opId(), acknowledge: [] });
		await waitFor(
			() => h.service.store.revision(row.id, 1)?.result === "succeeded",
			"first deploy",
		);
		head = C2;
		composeAt[C2] = PRIVILEGED;
		await git.check("careful");
		await waitFor(
			() => h.service.store.revision(row.id, 2)?.result === "needs-approval",
			"the gate",
		);
		expect(h.service.store.byName("careful")?.approval).toMatchObject({
			commit: C2,
			risks: ["privileged"],
		});
		expect(await git.check("careful")).toMatchObject({ deployed: false });
		const running = await h.host.docker.containers({ project: "careful" });
		expect(running.map((c) => c.state)).toEqual(["running"]);
	});

	test("failures are stored, counted, and raise attention after three; a success clears them", async () => {
		const row = await pollStack("flaky");
		headError = "The server refused the deploy key.";
		for (let i = 0; i < 3; i++) await git.check("flaky");
		expect(git.row(row.id)).toMatchObject({
			failCount: 3,
			lastError: "The server refused the deploy key.",
		});
		expect(git.pollTargets()).toEqual([
			{ name: "flaky", pollMinutes: 1, failCount: 3 },
		]);
		expect(git.attention().map((i) => i.id)).toEqual(["stack-git-poll:flaky"]);
		// the page of a stack is /docker/<name>; /stacks/<name> matches no page (G3 I-1)
		expect(git.attention()[0]?.href).toBe("/docker/flaky");
		headError = null;
		await git.check("flaky");
		expect(git.row(row.id)).toMatchObject({ failCount: 0, lastError: null });
		expect(git.attention()).toEqual([]);
	});

	test("the interval doubles with each failure up to one hour", () => {
		expect(GitStacks.intervalSeconds(5, 0)).toBe(300);
		expect(GitStacks.intervalSeconds(5, 1)).toBe(600);
		expect(GitStacks.intervalSeconds(5, 3)).toBe(2400);
		expect(GitStacks.intervalSeconds(60, 4)).toBe(3600);
		expect(GitStacks.intervalSeconds(1, 99)).toBe(3600);
	});

	test("only stacks in poll mode are polled", async () => {
		await makeGitStack("manual-one");
		await pollStack("poll-one");
		expect(git.pollTargets().map((t) => t.name)).toEqual(["poll-one"]);
	});
});

describe("pull now", () => {
	test("deploys the head when it is not the deployed commit, and nothing when it is", async () => {
		const row = await makeGitStack("pull");
		const first = await git.pullNow("pull");
		expect(first.head).toBe(C1);
		expect(first.jobId).not.toBeNull();
		await waitFor(
			() => h.service.store.revision(row.id, 1)?.result === "succeeded",
			"pull deploy",
		);
		expect(h.service.store.revision(row.id, 1)?.commit).toBe(C1);
		expect(await git.pullNow("pull")).toEqual({ jobId: null, head: C1 });
		head = C2;
		const second = await git.pullNow("pull");
		expect(second).toMatchObject({ head: C2 });
		await waitFor(
			() => h.service.store.revision(row.id, 2)?.result === "succeeded",
			"second pull",
		);
		expect(h.service.store.revision(row.id, 2)?.commit).toBe(C2);
	});

	test("a non-git stack and an unknown stack are refused", async () => {
		await h.service.create(inlineInput("plain"));
		await expect(git.pullNow("plain")).rejects.toMatchObject({
			code: "INVALID",
		});
		await expect(git.pullNow("nope")).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});
});

describe("plain deploy of a git stack (G1-2 I-8)", () => {
	test("what the fetched head adds waits for approval, though the dialog acknowledged the code", async () => {
		const row = await makeGitStack("plaindeploy");
		const first = await h.service.deploy({
			name: "plaindeploy",
			opId: opId(),
			acknowledge: [],
		});
		await h.jobs.ended(first.jobId);
		await waitFor(
			() => h.service.store.revision(row.id, 1)?.result === "succeeded",
			"first deploy",
		);
		head = C2;
		composeAt[C2] = PRIVILEGED;
		const second = await h.service.deploy({
			name: "plaindeploy",
			opId: opId(),
			acknowledge: ["privileged"],
		});
		await h.jobs.ended(second.jobId);
		await waitFor(
			() => h.service.store.revision(row.id, 2)?.result === "needs-approval",
			"the head waits",
		);
		const approval = h.service.store.byName("plaindeploy")?.approval;
		expect(approval).toMatchObject({ commit: C2, risks: ["privileged"] });
		expect(approval?.token).toMatch(/^[a-f0-9]{32}$/);
		expect(h.service.store.byName("plaindeploy")?.deployedRev).toBe(1);
	});
});

describe("rollback", () => {
	test("rolling back checks out the old commit, not the head", async () => {
		const row = await makeGitStack("back");
		await git.pullNow("back");
		await waitFor(
			() => h.service.store.revision(row.id, 1)?.result === "succeeded",
			"r1",
		);
		head = C2;
		await git.pullNow("back");
		await waitFor(
			() => h.service.store.revision(row.id, 2)?.result === "succeeded",
			"r2",
		);
		sourceCalls.length = 0;
		await h.service.rollback({ name: "back", rev: 1, opId: opId() });
		await waitFor(
			() => h.service.store.revision(row.id, 3)?.result === "succeeded",
			"rollback",
		);
		expect(sourceCalls).toEqual(["prepare 1"]);
		expect(h.service.store.revision(row.id, 3)).toMatchObject({
			trigger: "rollback",
			commit: C1,
		});
	});
});

describe("detaching from git", () => {
	/** A webhook stack that was deployed once, with a known webhook secret, a stored token and a git directory. */
	async function deployedGitStack(name: string) {
		const row = await webhookStack(name);
		await git.pullNow(name);
		await waitFor(
			() => h.service.store.revision(row.id, 1)?.result === "succeeded",
			"first deploy",
		);
		const layout = stackLayout(h.service.roots, row);
		mkdirSync(layout.gitDir ?? "", { recursive: true });
		writeFileSync(`${layout.gitDir}/HEAD`, "ref: refs/heads/main\n");
		writeFileSync(layout.runningCommit, C1);
		h.secrets.put(`stack/${row.id}/git-token`, "tok");
		h.service.env.set(name, "KEEP", "plain", "yes");
		h.service.env.set(name, "HIDDEN", "secret", "s3cret");
		return { row, layout };
	}
	const detach = (name: string) =>
		h.service.detachFromGit({ name, opId: opId() } as never);

	test("the stack becomes a directory stack over the files it checked out; revisions, env and the deployed revision stay", async () => {
		const { row, layout } = await deployedGitStack("keep");
		const jobsBefore = h.jobs.list({ kind: "stack.deploy" }).length;
		const detail = await detach("keep");
		expect(detail.warnings).toEqual([]);
		expect(detail.sourceSpec).toEqual({
			kind: "directory",
			path: layout.projectDir,
			composeFile: "compose.yaml",
		});
		const after = h.service.store.byName("keep");
		expect(after?.source).toEqual(detail.sourceSpec);
		expect(after?.autoDeploy.mode).toBe("manual");
		expect(after?.deployedRev).toBe(1);
		expect(h.service.store.revision(row.id, 1)).toMatchObject({
			result: "succeeded",
			commit: C1,
		});
		expect(h.service.store.maxRev(row.id)).toBe(1);
		expect((await h.service.env.list("keep")).vars.map((v) => v.key)).toEqual(
			expect.arrayContaining(["KEEP", "HIDDEN"]),
		);
		expect(h.secrets.has(`stack/${row.id}/env/HIDDEN`)).toBe(true);
		// nothing was deployed or touched, and the files are where they were
		expect(h.jobs.list({ kind: "stack.deploy" }).length).toBe(jobsBefore);
		expect(existsSync(layout.composeFile)).toBe(true);
		expect(detail.webhook).toBeNull();
		expect(detail.poll).toBeNull();
		expect(detail.deployKey).toBeNull();
	});

	test("the deploy key, the webhook, its deliveries, the token, the polling state and neod's git directory are removed", async () => {
		const { row, layout } = await deployedGitStack("clean");
		// another branch: the delivery id is recorded, nothing is deployed
		await hook("clean", { delivery: "d1", ref: "refs/heads/other" });
		const hookId = git.row(row.id)?.hookId ?? "";
		expect(
			h.db
				.select()
				.from(webhookDelivery)
				.all()
				.map((d) => d.hookId),
		).toContain(hookId);
		await detach("clean");
		expect(git.row(row.id)).toBeUndefined();
		expect(h.db.select().from(stackGit).all()).toEqual([]);
		expect(
			h.db
				.select()
				.from(webhookDelivery)
				.all()
				.filter((d) => d.hookId === hookId),
		).toEqual([]);
		for (const name of ["deploy-key", "webhook-secret", "git-token"])
			expect(h.secrets.has(`stack/${row.id}/${name}`)).toBe(false);
		expect(existsSync(layout.gitDir ?? "")).toBe(false);
		expect(existsSync(layout.runningCommit)).toBe(false);
		expect(git.pollTargets()).toEqual([]);
	});

	test("a delivery to the old webhook is refused afterwards", async () => {
		const { row } = await deployedGitStack("hooked");
		const hookId = git.row(row.id)?.hookId ?? "";
		await detach("hooked");
		const body = push();
		const answer = await git.handleHook(
			hookId,
			{ "x-hub-signature-256": sign(body, "the-secret") },
			body,
		);
		expect(answer.status).toBe(401);
		expect(answer.refused).toBe("unknown-hook");
		expect(h.service.store.maxRev(row.id)).toBe(1);
	});

	test("a pending approval is cleared; the git commit it named does not exist for a directory stack", async () => {
		const { row } = await deployedGitStack("approval");
		h.service.store.update(
			row.id,
			{
				approval: {
					commit: C2,
					risks: [],
					details: [],
					token: "tok",
					at: 1,
				},
			},
			0,
		);
		await detach("approval");
		expect(h.service.store.byName("approval")?.approval).toBeNull();
	});

	test("a failing cleanup step does not undo the detach and does not stop the other steps", async () => {
		const { row } = await deployedGitStack("flaky");
		const errors: unknown[] = [];
		(git as unknown as { o: { onError?: (e: unknown) => void } }).o.onError = (
			e,
		) => errors.push(e);
		const original = h.secrets.delete.bind(h.secrets);
		h.secrets.delete = (name: string) => {
			if (name.endsWith("/deploy-key")) throw new Error("disk says no");
			original(name);
		};
		const detail = await detach("flaky");
		expect(detail.sourceSpec.kind).toBe("directory");
		expect(errors).toHaveLength(1);
		// the owner is told what is still there, in words, and only about the step that failed
		expect(detail.warnings).toHaveLength(1);
		expect(detail.warnings[0]).toMatch(/deploy key/i);
		expect(detail.warnings[0]).toMatch(/still stored|not deleted/i);
		expect(h.secrets.has(`stack/${row.id}/webhook-secret`)).toBe(false);
		expect(git.row(row.id)).toBeUndefined();
	});

	test("refused: not a git stack, no checkout yet, a compose file below the top of the checkout, an unknown stack", async () => {
		await h.service.create(inlineInput("plain"));
		await expect(detach("plain")).rejects.toMatchObject({ code: "INVALID" });
		await expect(detach("nope")).rejects.toMatchObject({ code: "NOT_FOUND" });

		await makeGitStack("fresh");
		await expect(detach("fresh")).rejects.toMatchObject({
			code: "INVALID",
			message: expect.stringContaining("Deploy the stack once"),
		});
		expect(h.service.store.byName("fresh")?.source.kind).toBe("git");

		const { row, layout } = await deployedGitStack("nested");
		h.service.store.update(
			row.id,
			{
				source: {
					kind: "git",
					url: "ssh://git@git.example.test/me/app.git",
					branch: "main",
					composePath: "deploy/compose.yaml",
					auth: "deployKey",
					allowLan: true,
				},
			},
			0,
		);
		mkdirSync(`${layout.projectDir}/deploy`, { recursive: true });
		writeFileSync(`${layout.projectDir}/deploy/compose.yaml`, SIMPLE_COMPOSE);
		await expect(detach("nested")).rejects.toMatchObject({
			code: "INVALID",
			message: expect.stringContaining("deploy/compose.yaml"),
		});
		expect(h.service.store.byName("nested")?.source.kind).toBe("git");
		expect(git.row(row.id)).toBeDefined();
	});

	test("refused while a deploy of the stack runs", async () => {
		const { row } = await deployedGitStack("running");
		const started = await h.service.deploy({
			name: "running",
			opId: opId(),
			acknowledge: [],
		});
		expect(h.service.busyByName().has("running")).toBe(true);
		await expect(detach("running")).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(h.service.store.byName("running")?.source.kind).toBe("git");
		expect(git.row(row.id)).toBeDefined();
		await h.jobs.ended(started.jobId);
	});
});
