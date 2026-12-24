import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { StacksEvent } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Context } from "../context.js";
import { png, svg } from "../desktop/icon-fixtures.js";
import { StackIcons, wireStackIcons } from "../docker/stack-icons.js";
import { DeployKeys } from "../git/deploy-key.js";
import { GitStacks } from "../git/service.js";
import type { GitSource } from "../git/source.js";
import { StackMounts } from "../stacks/mounts.js";
import { fakeNas } from "../stacks/nas-test-support.js";
import {
	inlineInput,
	type StackHarness,
	stackHarness,
	waitFor,
} from "../stacks/test-support.js";
import { appRouter } from "./index.js";

let h: StackHarness;
let active = true;
let csrfOk = true;

beforeEach(() => {
	h = stackHarness();
	active = true;
	csrfOk = true;
});
afterEach(async () => {
	await h.close();
});

const signedOut = {
	session: null,
	services: {},
	deps: { auth: { isActive: () => false } },
	csrf: { valid: () => false },
	csrfHeader: undefined,
} as unknown as Context;

function signedIn(withStacks = true): Context {
	return {
		session: { id: "s1", ownerId: "owner" },
		peer: "127.0.0.1",
		ip: "127.0.0.1",
		network: "lan",
		services: withStacks ? { stacks: h.service, jobs: h.jobs } : {},
		deps: {
			db: h.db,
			clock: () => h.now.value,
			auth: {
				isActive: () => active,
			},
		},
		csrf: { valid: () => csrfOk },
		csrfHeader: "csrf",
		// the Files gate (a call that returns file content): the transport rule
		policy: { transportMode: () => "interim" },
		refusal: () => undefined,
	} as unknown as Context;
}

const caller = (ctx: Context = signedIn()) => appRouter.createCaller(ctx);

describe("stacks router (3.3)", () => {
	test("every procedure needs a session", async () => {
		const c = caller(signedOut);
		for (const call of [
			() => c.stacks.list(),
			() => c.stacks.get({ name: "jellyfin" }),
			() => c.stacks.revisions({ name: "jellyfin", limit: 5 }),
			() => c.stacks.deployments.list({ name: "jellyfin", limit: 5 }),
			() => c.stacks.compose.get({ name: "jellyfin" }),
			() => c.stacks.paths.browse({ dir: "/srv" }),
		])
			await expect(call()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
	});

	test("mutations need the CSRF token", async () => {
		csrfOk = false;
		const c = caller();
		await expect(c.stacks.create(inlineInput("a-stack"))).rejects.toMatchObject(
			{
				code: "FORBIDDEN",
			},
		);
		await expect(
			c.stacks.compose.save({
				name: "a-stack",
				text: "x",
				baseSha256: "0".repeat(64),
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			c.stacks.delete({
				name: "a-stack",
				confirm: "a-stack",
				removeVolumes: false,
				removeProjectDir: false,
				opId: "00000000-0000-4000-8000-000000000001",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	test("get of an unknown name is NOT_FOUND", async () => {
		await expect(
			caller().stacks.get({ name: "nothing" }),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});

	test("without the docker feature every call is UNAVAILABLE", async () => {
		await expect(caller(signedIn(false)).stacks.list()).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
		});
	});

	test("the audit of a create names the risks the owner ticked for its deploy", async () => {
		const compose =
			"services:\n  web:\n    image: busybox:1.36\n    network_mode: host\n";
		const { jobId } = await caller().stacks.create(
			inlineInput("ticked", {
				compose,
				deploy: true,
				review: {
					acknowledge: ["network_mode_host"],
					riskKeys: ["network_mode_host|web|"],
				},
			}),
		);
		await h.jobs.ended(jobId ?? "");
		expect(
			h.db.$client
				.prepare("select target from audit where action = 'stack.create'")
				.all(),
		).toEqual([{ target: "ticked acknowledged network_mode_host" }]);
	});

	test("create, list, get, compose and revisions round trip, and create is audited", async () => {
		const c = caller();
		const made = await c.stacks.create(inlineInput("web-app"));
		expect(made).toEqual({ name: "web-app", jobId: null });
		expect((await c.stacks.list()).map((s) => s.name)).toEqual(["web-app"]);
		const detail = await c.stacks.get({ name: "web-app" });
		expect(detail.sourceSpec).toEqual({ kind: "inline" });
		const text = await c.stacks.compose.get({ name: "web-app" });
		expect(text.readOnly).toBe(false);
		const check = await c.stacks.compose.validate({ text: text.text });
		expect(check.ok).toBe(true);
		expect(await c.stacks.revisions({ name: "web-app", limit: 5 })).toEqual([]);
		const rows = h.db.$client
			.prepare("select actor, action, target, ip from audit")
			.all();
		expect(rows).toEqual([
			{
				actor: "owner",
				action: "stack.create",
				target: "web-app",
				ip: "127.0.0.1",
			},
		]);
	});

	test("validate returns no internal fields", async () => {
		const check = await caller().stacks.compose.validate({
			text: "services:\n  a:\n    image: busybox:1.36\n    privileged: true\n",
		});
		expect(Object.keys(check).sort()).toEqual([
			"issues",
			"ok",
			"riskKeys",
			"risks",
			"services",
			"variables",
		]);
	});

	test("watch starts with a snapshot, then upserts and removals", async () => {
		const c = caller();
		await c.stacks.create(inlineInput("first"));
		const stream = await c.stacks.watch();
		const seen: StacksEvent[] = [];
		const reading = (async () => {
			for await (const event of stream) seen.push(event);
		})();
		await waitFor(() => seen.length === 1, "snapshot");
		expect(seen[0]).toMatchObject({ kind: "snapshot" });
		expect(
			seen[0]?.kind === "snapshot" && seen[0].stacks.map((s) => s.name),
		).toEqual(["first"]);
		await c.stacks.create(inlineInput("second"));
		await waitFor(
			() => seen.some((e) => e.kind === "upsert" && e.stack.name === "second"),
			"upsert",
		);
		active = false;
		h.service.touch("first");
		await expect(reading).rejects.toMatchObject({
			message: expect.stringMatching(/Sign in/),
		});
	});

	test("delete returns a job and the stack is gone when it ends", async () => {
		const c = caller();
		await c.stacks.create(inlineInput("short-lived"));
		const { jobId } = await c.stacks.delete({
			name: "short-lived",
			confirm: "short-lived",
			removeVolumes: false,
			removeProjectDir: true,
			opId: "00000000-0000-4000-8000-000000000002",
		});
		await h.jobs.ended(jobId);
		await waitFor(
			async () => (await c.stacks.list()).length === 0,
			"stack gone",
		);
	});

	test("paths.browse refuses a folder neod keeps for itself", async () => {
		await expect(
			caller().stacks.paths.browse({ dir: "/var/lib/neo" }),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
	});
});

describe("stacks.env (3.6)", () => {
	const set = (
		name: string,
		key: string,
		kind: "plain" | "secret",
		value: string,
	) => caller().stacks.env.set({ name, key, kind, value });

	test("list and set never return a secret value", async () => {
		await caller().stacks.create(inlineInput("envr"));
		const summary = await set("envr", "DB_PASSWORD", "secret", "hunter2-value");
		expect(JSON.stringify(summary)).not.toContain("hunter2-value");
		expect(summary.vars[0]).toMatchObject({
			key: "DB_PASSWORD",
			kind: "secret",
			value: null,
		});
		const listed = await caller().stacks.env.list({ name: "envr" });
		expect(JSON.stringify(listed)).not.toContain("hunter2-value");
	});

	test("reveal returns the value and audits without it; no fresh login is asked for", async () => {
		await caller().stacks.create(inlineInput("envr"));
		await set("envr", "DB_PASSWORD", "secret", "hunter2-value");
		const got = await caller().stacks.env.reveal({
			name: "envr",
			key: "DB_PASSWORD",
		});
		expect(got).toEqual({ value: "hunter2-value" });
		const audit = JSON.stringify(
			h.db.$client.prepare("select * from audit").all(),
		);
		expect(audit).toContain("stack.secret.reveal");
		expect(audit).toContain("envr DB_PASSWORD");
		expect(audit).not.toContain("hunter2-value");
	});

	test("an export with secrets is audited without them; one without secrets has none", async () => {
		await caller().stacks.create(inlineInput("envr"));
		await set("envr", "PLAIN_ONE", "plain", "1");
		await set("envr", "DB_PASSWORD", "secret", "hunter2-value");
		const plain = await caller().stacks.env.export({
			name: "envr",
			includeSecrets: false,
		});
		expect(plain.text).toContain('PLAIN_ONE="1"');
		expect(plain.text).not.toContain("hunter2-value");
		const full = await caller().stacks.env.export({
			name: "envr",
			includeSecrets: true,
		});
		expect(full.text).toContain('DB_PASSWORD="hunter2-value"');
		const audit = JSON.stringify(
			h.db.$client.prepare("select * from audit").all(),
		);
		expect(audit).toContain("stack.secret.export");
		expect(audit).not.toContain("hunter2-value");
	});

	test("set, delete and import are audited by name and key only", async () => {
		await caller().stacks.create(inlineInput("envr"));
		await set("envr", "API_TOKEN", "secret", "tok-abcdef");
		await caller().stacks.env.import({
			name: "envr",
			text: "X_SECRET=zzz-value\n",
			secretsByName: true,
		});
		await caller().stacks.env.delete({ name: "envr", key: "API_TOKEN" });
		const audit = JSON.stringify(
			h.db.$client.prepare("select * from audit").all(),
		);
		for (const action of [
			"stack.env.set",
			"stack.env.import",
			"stack.env.delete",
		])
			expect(audit).toContain(action);
		expect(audit).not.toContain("tok-abcdef");
		expect(audit).not.toContain("zzz-value");
	});

	test("nothing is saved on a stack made again under the name of the one looked at", async () => {
		await caller().stacks.create(inlineInput("envr"));
		await set("envr", "KEPT", "plain", "1");
		const id = "stalestack99";
		for (const save of [
			() =>
				caller().stacks.env.set({
					name: "envr",
					id,
					key: "KEPT",
					kind: "plain",
					value: "2",
				}),
			() => caller().stacks.env.delete({ name: "envr", id, key: "KEPT" }),
			() =>
				caller().stacks.env.import({
					name: "envr",
					id,
					text: "NEW=3\n",
					secretsByName: false,
				}),
			() =>
				caller().stacks.settings.update({
					name: "envr",
					id,
					patch: { description: "typed for another" },
				}),
			async () =>
				caller().stacks.compose.save({
					name: "envr",
					id,
					text: "services: {}\n",
					// the same text as the old stack's: the file alone does not tell them apart
					baseSha256: (await caller().stacks.compose.get({ name: "envr" }))
						.sha256,
				}),
			() =>
				caller().stacks.publishing.setDirect({
					name: "envr",
					id,
					enabled: true,
					service: "web",
					containerPort: 80,
					hostPort: 8090,
				}),
			() =>
				caller().stacks.publishing.setLanAccess({
					name: "envr",
					id,
					enabled: true,
				}),
		])
			await expect(save()).rejects.toMatchObject({ code: "CONFLICT" });
		expect((await caller().stacks.env.list({ name: "envr" })).vars).toEqual([
			expect.objectContaining({ key: "KEPT", value: "1" }),
		]);
		expect((await caller().stacks.get({ name: "envr" })).description).not.toBe(
			"typed for another",
		);
	});

	test("every env call needs a session and a mutation needs CSRF", async () => {
		await expect(
			caller(signedOut).stacks.env.list({ name: "envr" }),
		).rejects.toMatchObject({
			code: "UNAUTHORIZED",
		});
		csrfOk = false;
		await expect(
			caller().stacks.env.reveal({ name: "envr", key: "A" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
});

describe("stacks deploy (3.5)", () => {
	const op = (n: number) =>
		`00000000-0000-4000-8000-${String(100 + n).padStart(12, "0")}`;
	const audits = () =>
		h.db.$client.prepare("select action, target from audit").all() as {
			action: string;
			target: string;
		}[];

	test("every call needs a session and a mutation needs CSRF", async () => {
		const c = caller(signedOut);
		for (const call of [
			() => c.stacks.deploy({ name: "x", opId: op(1), acknowledge: [] }),
			() => c.stacks.rollback({ name: "x", rev: 1, opId: op(2) }),
			() =>
				c.stacks.approve({
					name: "x",
					opId: op(3),
					acknowledge: [],
					token: "t",
				}),
			() => c.stacks.action({ name: "x", action: "stop", opId: op(4) }),
			() =>
				c.stacks.settings.update({ name: "x", patch: { description: "d" } }),
			() => c.jobs.logTail({ id: "aaaaaaaaaaaa", fromLine: 0 }),
		])
			await expect(call()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
		csrfOk = false;
		await expect(
			caller().stacks.deploy({ name: "x", opId: op(5), acknowledge: [] }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	test("deploy, action, rollback and settings round trip and are audited without hook text", async () => {
		const c = caller();
		await c.stacks.create(inlineInput("flow"));
		const first = await c.stacks.deploy({
			name: "flow",
			opId: op(10),
			acknowledge: [],
			message: "first",
		});
		expect(first).toMatchObject({ rev: 1, jobId: expect.any(String) });
		await h.jobs.ended(first.jobId);
		await waitFor(
			async () =>
				(await c.stacks.list())[0]?.lastDeploy?.result === "succeeded",
			"deploy over",
		);
		expect(await c.stacks.revisions({ name: "flow", limit: 5 })).toMatchObject([
			{ rev: 1, result: "succeeded", message: "first", trigger: "manual" },
		]);
		expect(
			await c.stacks.deployments.list({ name: "flow", limit: 5 }),
		).toMatchObject([
			{
				jobId: first.jobId,
				kind: "deploy",
				rev: 1,
				trigger: "manual",
				state: "succeeded",
			},
		]);
		await expect(
			c.stacks.deployments.list({ name: "nothing", limit: 5 }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		// the same opId gives the same answer and no second deploy
		expect(
			await c.stacks.deploy({
				name: "flow",
				opId: op(10),
				acknowledge: [],
				message: "first",
			}),
		).toEqual(first);

		const stop = await c.stacks.action({
			name: "flow",
			action: "stop",
			opId: op(11),
		});
		await h.jobs.ended(stop.jobId);
		expect(h.jobs.get(stop.jobId)?.state).toBe("succeeded");

		const detail = await c.stacks.settings.update({
			name: "flow",
			patch: {
				hooks: { pre: "echo SECRET-HOOK-TEXT", post: "" },
				restartPolicy: "unless-stopped",
			},
		});
		expect(detail.hooks.pre).toBe("echo SECRET-HOOK-TEXT");
		expect(detail.restartPolicy).toBe("unless-stopped");

		const back = await c.stacks.rollback({
			name: "flow",
			rev: 1,
			opId: op(12),
		});
		await h.jobs.ended(back.jobId);
		expect(back.rev).toBe(2);

		const rows = audits();
		// the rollback job's own `stack.rollback.files` row comes when the job runs, so it is not part of the request order
		expect(
			rows.map((r) => r.action).filter((a) => a !== "stack.rollback.files"),
		).toEqual([
			"stack.create",
			"stack.deploy",
			"stack.deploy", // the repeated request is audited too
			"stack.stop",
			"stack.settings",
			"stack.rollback",
		]);
		expect(rows.find((r) => r.action === "stack.settings")?.target).toBe(
			"flow hooks,restartPolicy",
		);
		expect(JSON.stringify(rows)).not.toContain("SECRET-HOOK-TEXT");
	});

	test("deploying an unknown stack is NOT_FOUND, approving with nothing waiting is CONFLICT, a git setting on an inline stack is INVALID", async () => {
		const c = caller();
		await expect(
			c.stacks.deploy({ name: "ghost", opId: op(20), acknowledge: [] }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await c.stacks.create(inlineInput("plain"));
		await expect(
			c.stacks.approve({
				name: "plain",
				opId: op(21),
				acknowledge: [],
				token: "t",
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(
			c.stacks.settings.update({ name: "plain", patch: { branch: "main" } }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});

	test("jobs.logTail streams the log from a line on and ends with final", async () => {
		const c = caller();
		await c.stacks.create(inlineInput("logs"));
		const { jobId } = await c.stacks.deploy({
			name: "logs",
			opId: op(30),
			acknowledge: [],
		});
		const collect = async (fromLine: number) => {
			const lines: string[] = [];
			let next = fromLine;
			let final = false;
			for await (const piece of await c.jobs.logTail({ id: jobId, fromLine })) {
				lines.push(...piece.lines);
				next = piece.nextLine;
				final = piece.final;
			}
			return { lines, next, final };
		};
		const all = await collect(0);
		expect(all.final).toBe(true);
		expect(all.lines[0]).toMatch(/^'docker' 'compose'/);
		expect(all.next).toBe(all.lines.length);
		// resuming at a line gives the rest, and nothing at the end gives only the final marker
		const rest = await collect(2);
		expect(rest.lines).toEqual(all.lines.slice(2));
		const end = await collect(all.next);
		expect(end).toEqual({ lines: [], next: all.next, final: true });
	});

	test("jobs.logTail of an unknown job is NOT_FOUND and a signed-out session ends the stream", async () => {
		await expect(
			(async () => {
				for await (const _ of await caller().jobs.logTail({
					id: "zzzzzzzzzzzz",
					fromLine: 0,
				}));
			})(),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await caller().stacks.create(inlineInput("gone"));
		const { jobId } = await caller().stacks.deploy({
			name: "gone",
			opId: op(40),
			acknowledge: [],
		});
		await h.jobs.ended(jobId);
		active = false;
		await expect(
			(async () => {
				for await (const _ of await caller().jobs.logTail({
					id: jobId,
					fromLine: 0,
				}));
			})(),
		).rejects.toMatchObject({ message: expect.stringMatching(/Sign in/) });
	});
});

describe("stacks.git (3.4)", () => {
	const audits = () =>
		h.db.$client.prepare("select action, target from audit").all() as {
			action: string;
			target: string;
		}[];
	let git: GitStacks;
	let accessCalls: unknown[];
	let accessResult: Record<string, unknown>;

	beforeEach(() => {
		accessCalls = [];
		accessResult = { ok: true, head: "1".repeat(40), error: null };
		const keys = new DeployKeys(
			h.db,
			h.secrets,
			() => h.now.value,
			() => h.dirs.tmp,
		);
		git = new GitStacks({
			db: h.db,
			stacks: h.service,
			secrets: h.secrets,
			keys,
			source: {
				head: async () => "1".repeat(40),
				testAccess: async (spec: unknown) => {
					accessCalls.push(spec);
					return accessResult;
				},
			} as unknown as GitSource,
			clock: () => h.now.value,
		});
		git.attach();
	});

	const withGit = (): Context => {
		const ctx = signedIn() as unknown as { services: Record<string, unknown> };
		ctx.services.git = git;
		return ctx as unknown as Context;
	};
	const SSH = "ssh://git@git.example.test/me/app.git";
	const FINGERPRINT = "SHA256:uNiVztksCsDhcc0u9e8BujQXVUpKZIDTMczCvj3tD2s";

	test("every call needs a session, a mutation needs CSRF, and without the service every call is UNAVAILABLE", async () => {
		const out = caller(signedOut);
		await expect(out.stacks.git.deployKey({})).rejects.toMatchObject({
			code: "UNAUTHORIZED",
		});
		await expect(out.stacks.git.pullNow({ name: "x" })).rejects.toMatchObject({
			code: "UNAUTHORIZED",
		});
		csrfOk = false;
		await expect(
			caller(withGit()).stacks.git.deployKey({}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		csrfOk = true;
		await expect(caller().stacks.git.deployKey({})).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
		});
	});

	test("deployKey gives a draft key (public part and fingerprint only) and audits the call", async () => {
		const key = await caller(withGit()).stacks.git.deployKey({});
		expect(key.publicKey).toMatch(/^ssh-ed25519 /);
		expect(key.fingerprint).toMatch(/^SHA256:/);
		expect(key.draftId).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
		expect(JSON.stringify(key)).not.toContain("PRIVATE");
		expect(audits().map((a) => a.action)).toContain("stack.git.deploy-key");
	});

	test("dropDraftKey deletes the draft and its private key, needs CSRF, and is audited", async () => {
		const c = caller(withGit());
		const key = await c.stacks.git.deployKey({ draftId: "dropped-aaaaaaaaaa" });
		csrfOk = false;
		await expect(
			c.stacks.git.dropDraftKey({ draftId: key.draftId }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		csrfOk = true;
		expect(h.secrets.list("draft/")).toHaveLength(2);
		await c.stacks.git.dropDraftKey({ draftId: key.draftId });
		expect(h.secrets.list("draft/")).toEqual([]);
		// a second time (the wizard closes after the stack took the key) does nothing
		await c.stacks.git.dropDraftKey({ draftId: key.draftId });
		expect(audits().map((a) => a.action)).toContain(
			"stack.git.deploy-key.drop",
		);
	});

	test("keepDraftKey keeps the key of an open setup, needs CSRF, and shows nothing", async () => {
		const c = caller(withGit());
		const key = await c.stacks.git.deployKey({ draftId: "kept-aaaaaaaaaaaa" });
		csrfOk = false;
		await expect(
			c.stacks.git.keepDraftKey({ draftId: key.draftId }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		csrfOk = true;
		expect(
			await c.stacks.git.keepDraftKey({ draftId: key.draftId }),
		).toBeUndefined();
		await c.stacks.git.keepDraftKey({ draftId: "never-made-aaaaaaaa" });
		expect(h.secrets.list("draft/")).toHaveLength(2);
	});

	test("testAccess passes the draft key to the source, asks for the host key confirmation flag through, and is audited", async () => {
		const c = caller(withGit());
		const key = await c.stacks.git.deployKey({});
		accessResult = {
			ok: true,
			head: "1".repeat(40),
			error: null,
			hostKey: { fingerprint: FINGERPRINT, known: true, recorded: true },
		};
		const result = await c.stacks.git.testAccess({
			url: SSH,
			branch: "main",
			auth: "deployKey",
			allowLan: true,
			draftId: key.draftId,
			trustHost: true,
			trustFingerprints: [FINGERPRINT],
		});
		expect(result).toEqual(accessResult);
		expect(accessCalls[0]).toMatchObject({
			url: SSH,
			owner: { kind: "draft", draftId: key.draftId },
			trustHost: true,
			trustFingerprints: [FINGERPRINT],
		});
		await expect(
			c.stacks.git.testAccess({
				url: SSH,
				branch: "main",
				auth: "deployKey",
				allowLan: true,
				trustHost: true,
				trustFingerprints: ["not a fingerprint"],
			}),
		).rejects.toThrow();
		expect(audits().map((a) => a.action)).toContain("stack.git.trust-host");
	});

	test("a key recorded by a call whose access test then failed is still audited as trust-host", async () => {
		accessResult = {
			ok: false,
			head: null,
			error: "The branch or tag main does not exist in the repository",
			hostKey: { fingerprint: FINGERPRINT, known: true, recorded: true },
		};
		await caller(withGit()).stacks.git.testAccess({
			url: SSH,
			branch: "main",
			auth: "none",
			allowLan: true,
			trustHost: true,
			trustFingerprints: [FINGERPRINT],
		});
		expect(audits().map((a) => a.action)).toEqual(["stack.git.trust-host"]);
	});

	test("a trust request that recorded nothing is audited as an ordinary test, not as trust-host", async () => {
		const c = caller(withGit());
		const base = {
			url: SSH,
			branch: "main",
			auth: "none" as const,
			allowLan: true,
			trustHost: true,
		};
		// refused: the key changed between the scans; and a trust request without fingerprints; and a key known before
		for (const hostKey of [
			{
				fingerprint: FINGERPRINT,
				known: false,
				changedSinceSeen: true,
				fingerprints: [FINGERPRINT],
			},
			{ fingerprint: FINGERPRINT, known: false, fingerprints: [FINGERPRINT] },
			{ fingerprint: FINGERPRINT, known: true, recorded: false },
		]) {
			accessResult = { ok: false, head: null, error: "x", hostKey };
			await c.stacks.git.testAccess({
				...base,
				...(hostKey.known ? {} : { trustFingerprints: [FINGERPRINT] }),
			});
		}
		await c.stacks.git.testAccess(base);
		const actions = audits().map((a) => a.action);
		expect(actions).not.toContain("stack.git.trust-host");
		expect(actions.filter((a) => a === "stack.git.test")).toHaveLength(4);
	});

	test("testAccess refuses hostile urls at the schema", async () => {
		for (const url of [
			"ext::sh -c x",
			"file:///etc",
			"--upload-pack=x",
			"https://u:p@h/r",
		])
			await expect(
				caller(withGit()).stacks.git.testAccess({
					url,
					branch: "main",
					auth: "none",
					allowLan: false,
				}),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(accessCalls).toEqual([]);
	});

	test("regenerateWebhookSecret needs a login of the last 5 minutes, shows the secret once and audits without it", async () => {
		await h.service.create(
			inlineInput("hooked", {
				source: {
					kind: "git",
					url: SSH,
					branch: "main",
					composePath: "compose.yaml",
					auth: "deployKey",
					allowLan: true,
				},
				compose: undefined,
			}),
		);
		const out = await caller(withGit()).stacks.git.regenerateWebhookSecret({
			name: "hooked",
		});
		expect(out.secret.length).toBeGreaterThanOrEqual(40);
		expect(out.url).toMatch(/\/hooks\/git\/[A-Za-z0-9_-]{22}$/);
		expect(JSON.stringify(audits())).not.toContain(out.secret);
		expect(audits().map((a) => a.action)).toContain("stack.git.webhook-secret");
		await expect(
			caller(withGit()).stacks.git.regenerateWebhookSecret({ name: "nope" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	describe("detach", () => {
		const op = "00000000-0000-4000-8000-000000000601";
		const sshStack = () =>
			inlineInput("detachme", {
				source: {
					kind: "git",
					url: SSH,
					branch: "main",
					composePath: "compose.yaml",
					auth: "deployKey",
					allowLan: true,
				},
				compose: undefined,
			});

		test("needs a session and the CSRF token", async () => {
			await expect(
				caller(signedOut).stacks.git.detach({ name: "detachme", opId: op }),
			).rejects.toMatchObject({ code: "UNAUTHORIZED" });
			csrfOk = false;
			await expect(
				caller(withGit()).stacks.git.detach({ name: "detachme", opId: op }),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		});

		test("a stack with no checkout yet is refused and not audited; an unknown stack is NOT_FOUND", async () => {
			await h.service.create(sshStack());
			await expect(
				caller(withGit()).stacks.git.detach({ name: "detachme", opId: op }),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
			await expect(
				caller(withGit()).stacks.git.detach({
					name: "nope",
					opId: "00000000-0000-4000-8000-000000000602",
				}),
			).rejects.toMatchObject({ code: "NOT_FOUND" });
			expect(audits().map((a) => a.action)).not.toContain("stack.git.detach");
		});

		test("detaches a stack that has its checkout, returns the detail, and audits the name", async () => {
			await h.service.create(sshStack());
			const row = h.service.store.byName("detachme");
			if (!row) throw new Error("not created");
			const layout = h.service.layoutOf(row);
			mkdirSync(layout.projectDir, { recursive: true });
			writeFileSync(
				layout.composeFile,
				"services:\n  web:\n    image: busybox:1.36\n",
			);
			const detail = await caller(withGit()).stacks.git.detach({
				name: "detachme",
				opId: op,
			});
			expect(detail.sourceSpec).toMatchObject({
				kind: "directory",
				path: layout.projectDir,
				composeFile: "compose.yaml",
			});
			expect(detail.deployKey).toBeNull();
			expect(detail.warnings).toEqual([]);
			expect(audits()).toContainEqual({
				action: "stack.git.detach",
				target: "detachme",
			});
		});
	});

	test("pullNow of an inline stack is refused", async () => {
		await h.service.create(inlineInput("plain"));
		await expect(
			caller(withGit()).stacks.git.pullNow({ name: "plain" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});
});

describe("stacks.storage router (3.18)", () => {
	const audits = () =>
		h.db.$client.prepare("select action, target from audit").all() as {
			action: string;
			target: string;
		}[];
	const withMounts = () => {
		const ctx = signedIn();
		ctx.services = {
			...ctx.services,
			stackMounts: new StackMounts({
				db: h.db,
				store: h.service.store,
				docker: h.host.docker,
				storage: fakeNas([{ name: "nas" }]),
				volumes: async () => [],
				composeView: async () => ({ services: ["web"], mounts: [] }),
				composeText: async () => null,
				overrideText: () => null,
			}),
		};
		return ctx;
	};

	test("needs a session and the CSRF token, and is UNAVAILABLE without the mounts service", async () => {
		await h.service.create(inlineInput("files"));
		await expect(
			caller(signedOut).stacks.storage.list({ name: "files" }),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
		csrfOk = false;
		await expect(
			caller(withMounts()).stacks.storage.addMount({
				name: "files",
				service: "web",
				kind: "bind",
				source: "/srv/x",
				target: "/x",
				readOnly: false,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		csrfOk = true;
		await expect(
			caller().stacks.storage.list({ name: "files" }),
		).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
	});

	test("add, list and remove a mount round trip and are audited; a hostile source is refused before anything is stored", async () => {
		await h.service.create(inlineInput("files"));
		const c = caller(withMounts());
		await expect(
			c.stacks.storage.addMount({
				name: "files",
				service: "web",
				kind: "bind",
				source: "/etc",
				target: "/x",
				readOnly: false,
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await c.stacks.storage.addMount({
			name: "files",
			service: "web",
			kind: "bind",
			source: "/srv/files",
			target: "/files",
			readOnly: true,
		});
		const list = await c.stacks.storage.list({ name: "files" });
		expect(list.mounts).toMatchObject([
			{
				kind: "bind",
				source: "/srv/files",
				target: "/files",
				readOnly: true,
				origin: "neo",
				service: "web",
			},
		]);
		await c.stacks.storage.removeMount({
			name: "files",
			service: "web",
			target: "/files",
		});
		expect((await c.stacks.storage.list({ name: "files" })).mounts).toEqual([]);
		expect(audits().map((a) => a.action)).toEqual([
			"stack.mount.add",
			"stack.mount.remove",
		]);
	});
});

describe("stacks.storage.updateMount", () => {
	test("changes the row and is audited once; a refused update is not", async () => {
		await h.service.create(inlineInput("blog"));
		const ctx = signedIn();
		ctx.services = {
			...ctx.services,
			stackMounts: new StackMounts({
				db: h.db,
				store: h.service.store,
				docker: h.host.docker,
				storage: fakeNas([{ name: "nas" }]),
				volumes: async () => [],
				composeView: async () => ({ services: ["web"], mounts: [] }),
				composeText: async () => null,
				overrideText: () => null,
			}),
		};
		const c = caller(ctx);
		await c.stacks.storage.addMount({
			name: "blog",
			service: "web",
			kind: "bind",
			source: "/srv/data",
			target: "/data",
			readOnly: false,
		});
		const updates = () =>
			h.db.$client
				.prepare("select target from audit where action = 'stack.mount.update'")
				.all();
		const input = {
			name: "blog",
			service: "web",
			target: "/data",
			source: "/srv/data",
			newTarget: "/files",
			readOnly: true,
		};
		await expect(
			c.stacks.storage.updateMount({ ...input, source: "/etc" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(updates()).toEqual([]);
		await c.stacks.storage.updateMount(input);
		expect(
			(await c.stacks.storage.list({ name: "blog" })).mounts,
		).toMatchObject([
			{ source: "/srv/data", target: "/files", readOnly: true },
		]);
		expect(updates()).toEqual([{ target: "blog web /data -> /files" }]);
		csrfOk = false;
		await expect(
			c.stacks.storage.updateMount({ ...input, target: "/files" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		csrfOk = true;
	});
});

describe("stacks.deployedView", () => {
	test("answers what the service reads, needs a session, and knows the stack", async () => {
		await h.service.create(inlineInput("seen"));
		expect(await caller().stacks.deployedView({ name: "seen" })).toEqual({
			override: null,
			merged: null,
			mergeFailed: false,
		});
		const view = {
			override: "services: {}\n",
			merged: "name: seen\n",
			mergeFailed: false,
		};
		vi.spyOn(h.service, "deployedView").mockReturnValueOnce(view);
		expect(await caller().stacks.deployedView({ name: "seen" })).toEqual(view);
		await expect(
			caller().stacks.deployedView({ name: "gone" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			caller(signedOut).stacks.deployedView({ name: "seen" }),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
	});
});

describe("stacks.icon", () => {
	const audits = () =>
		h.db.$client
			.prepare(
				"select action, target from audit where action like 'stack.icon%'",
			)
			.all();
	const withIcons = () => {
		const icons = new StackIcons({ db: h.db, clock: () => 1 });
		wireStackIcons(h.service, icons);
		const ctx = signedIn();
		ctx.services = { ...ctx.services, stackIcons: icons };
		return ctx;
	};
	const listed = async (c: ReturnType<typeof caller>) =>
		(await c.stacks.list())[0]?.icon;

	test("upload and remove change the listed icon and are audited", async () => {
		await h.service.create(inlineInput("pics"));
		const c = caller(withIcons());
		const touch = vi.spyOn(h.service, "touch");
		await c.stacks.icon.upload({
			name: "pics",
			png: png().toString("base64"),
		});
		expect(await listed(c)).toMatchObject({
			kind: "own",
			url: expect.stringMatching(/^\/api\/docker\/stack-icon\/.+\/own\?v=/),
		});
		expect(touch).toHaveBeenCalledWith("pics");
		await c.stacks.icon.remove({ name: "pics" });
		expect(await listed(c)).toBeNull();
		expect(audits()).toEqual([
			{ action: "stack.icon.set", target: "pics upload" },
			{ action: "stack.icon.remove", target: "pics" },
		]);
	});

	test("an address names the host in the audit, never the whole address", async () => {
		await h.service.create(inlineInput("pics"));
		const ctx = withIcons();
		const stored = vi
			.spyOn(ctx.services.stackIcons as StackIcons, "setFromAddress")
			.mockResolvedValueOnce();
		const url = "https://icons.example/a.png?token=secret";
		await caller(ctx).stacks.icon.fromAddress({ name: "pics", url });
		expect(stored).toHaveBeenCalledWith(expect.any(String), url);
		expect(audits()).toEqual([
			{ action: "stack.icon.set", target: "pics address icons.example" },
		]);
	});

	test("a refused picture or address changes and audits nothing", async () => {
		await h.service.create(inlineInput("pics"));
		const c = caller(withIcons());
		await expect(
			c.stacks.icon.upload({ name: "pics", png: svg().toString("base64") }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			c.stacks.icon.fromAddress({
				name: "pics",
				url: "http://icons.example/a.png",
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(await listed(c)).toBeNull();
		expect(audits()).toEqual([]);
	});

	test("needs a session and CSRF, knows the stack, and is UNAVAILABLE without icons", async () => {
		await h.service.create(inlineInput("pics"));
		const input = { name: "pics", png: png().toString("base64") };
		await expect(
			caller(signedOut).stacks.icon.upload(input),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
		csrfOk = false;
		await expect(
			caller(withIcons()).stacks.icon.remove({ name: "pics" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		csrfOk = true;
		await expect(
			caller(withIcons()).stacks.icon.remove({ name: "gone" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(caller().stacks.icon.upload(input)).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
		});
	});
});

describe("stacks files procedures", () => {
	const op = (n: number) =>
		`00000000-0000-4000-8000-${String(700 + n).padStart(12, "0")}`;
	const rows = () =>
		h.db.$client
			.prepare("select action, target, detail from audit order by id")
			.all() as { action: string; target: string; detail: string | null }[];

	async function deployed(name: string, files: Record<string, string>) {
		const c = caller();
		await c.stacks.create(inlineInput(name));
		for (const [path, text] of Object.entries(files)) {
			mkdirSync(dirname(join(h.dirs.projects, name, path)), {
				recursive: true,
			});
			writeFileSync(join(h.dirs.projects, name, path), text);
		}
		return deploy(name, 1);
	}
	async function deploy(name: string, n: number) {
		const result = await caller().stacks.deploy({
			name,
			opId: op(n),
			acknowledge: [],
		});
		await h.jobs.ended(result.jobId);
		await waitFor(
			() => !h.service.busyByName().has(name),
			"the stack to be idle",
		);
		return result;
	}

	test("every files call needs a session", async () => {
		const c = caller(signedOut);
		for (const call of [
			() => c.stacks.filesStatus({ name: "x" }),
			() => c.stacks.filesDiff({ name: "x", rev: 1, path: "a.txt" }),
			() => c.stacks.filesRestorePlan({ name: "x", rev: 1 }),
		])
			await expect(call()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
	});

	test("filesStatus counts an edit; a git stack is none", async () => {
		await deployed("edited", { "app.txt": "one" });
		const c = caller();
		expect(await c.stacks.filesStatus({ name: "edited" })).toMatchObject({
			state: "clean",
		});
		writeFileSync(join(h.dirs.projects, "edited", "app.txt"), "two");
		expect(await c.stacks.filesStatus({ name: "edited" })).toMatchObject({
			state: "changed",
			changed: 1,
			paths: ["app.txt"],
		});
		await h.service.create(
			inlineInput("fromgit", {
				source: {
					kind: "git",
					url: "ssh://git@git.example.test/org/repo.git",
					branch: "main",
					composePath: "compose.yaml",
					auth: "deployKey",
					allowLan: true,
				},
				compose: undefined,
			}),
		);
		expect(await c.stacks.filesStatus({ name: "fromgit" })).toMatchObject({
			state: "none",
		});
	});

	test("filesDiff gives text for a changed file, NOT_FOUND outside the change list, and refuses .. in the path", async () => {
		await deployed("diffed", { "app.txt": "one\n", "same.txt": "same" });
		writeFileSync(join(h.dirs.projects, "diffed", "app.txt"), "one\ntwo\n");
		await deploy("diffed", 2);
		const c = caller();
		expect(
			await c.stacks.filesDiff({ name: "diffed", rev: 2, path: "app.txt" }),
		).toMatchObject({
			change: "M",
			before: { text: "one\n" },
			after: { text: "one\ntwo\n" },
		});
		await expect(
			c.stacks.filesDiff({ name: "diffed", rev: 2, path: "same.txt" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			c.stacks.filesDiff({ name: "diffed", rev: 2, path: "../etc/passwd" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			c.stacks.filesDiff({ name: "diffed", rev: 2, path: "/etc/passwd" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});

	// M-4: the content of a stack's files is readable through the Files gate (the transport rule),
	// and so also through the diff; the status and the restore plan list paths only
	test("filesDiff needs the Files gate; filesStatus and filesRestorePlan need a session only", async () => {
		await deployed("gated", { "app.txt": "one\n" });
		writeFileSync(join(h.dirs.projects, "gated", "app.txt"), "one\ntwo\n");
		await deploy("gated", 2);
		const c = caller();
		expect(await c.stacks.filesStatus({ name: "gated" })).toBeDefined();
		expect(
			await c.stacks.filesRestorePlan({ name: "gated", rev: 1 }),
		).toBeDefined();
		expect(
			await c.stacks.filesDiff({ name: "gated", rev: 2, path: "app.txt" }),
		).toMatchObject({ change: "M" });
		// the transport rule is the gate's too
		const closed = signedIn();
		(closed as unknown as { peer: string }).peer = "192.168.1.50";
		await expect(
			caller(closed).stacks.filesDiff({
				name: "gated",
				rev: 2,
				path: "app.txt",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	test("filesRestorePlan lists replace, create and delete", async () => {
		await deployed("planned", { "a.txt": "one", "b.txt": "bee" });
		const dir = join(h.dirs.projects, "planned");
		writeFileSync(join(dir, "a.txt"), "changed");
		rmSync(join(dir, "b.txt"));
		writeFileSync(join(dir, "c.txt"), "new");
		await deploy("planned", 2);
		expect(
			await caller().stacks.filesRestorePlan({ name: "planned", rev: 1 }),
		).toEqual({
			versioned: true,
			note: null,
			replace: ["a.txt"],
			create: ["b.txt"],
			delete: ["c.txt"],
			total: 3,
		});
	});

	test("revisions carry the files fields", async () => {
		await deployed("carry", { "a.txt": "one" });
		expect(
			await caller().stacks.revisions({ name: "carry", limit: 5 }),
		).toMatchObject([
			{
				rev: 1,
				filesVersioned: true,
				filesChanged: {
					entries: [{ path: "a.txt", change: "A", bytes: 3 }],
					total: 1,
				},
				filesNote: null,
			},
		]);
	});

	test("the rollback audit row carries filesRestored from the dry run", async () => {
		await deployed("audited", { "a.txt": "one", "b.txt": "bee" });
		const dir = join(h.dirs.projects, "audited");
		writeFileSync(join(dir, "a.txt"), "changed");
		writeFileSync(join(dir, "c.txt"), "new");
		await deploy("audited", 2);
		const back = await caller().stacks.rollback({
			name: "audited",
			rev: 1,
			opId: op(3),
		});
		await h.jobs.ended(back.jobId);
		const row = rows().find((r) => r.action === "stack.rollback");
		expect(row?.target).toBe("audited to r1");
		expect(JSON.parse(row?.detail ?? "null")).toEqual({ filesRestored: 2 });
		// the job's own row has the numbers that were really done and no paths
		const done = rows().find((r) => r.action === "stack.rollback.files");
		expect(JSON.parse(done?.detail ?? "null")).toMatchObject({
			filesRestored: 1,
			filesDeleted: 1,
		});
		expect(JSON.stringify(rows())).not.toContain("a.txt");
	});

	test("a rollback to a revision that is not versioned says filesRestored 0", async () => {
		await deployed("plain", { "a.txt": "one" });
		const row = h.service.store.byName("plain");
		h.service.store.updateRevision(row?.id as string, 1, { filesCommit: null });
		await deploy("plain", 2);
		const back = await caller().stacks.rollback({
			name: "plain",
			rev: 1,
			opId: op(4),
		});
		await h.jobs.ended(back.jobId);
		const audited = rows().find((r) => r.action === "stack.rollback");
		expect(JSON.parse(audited?.detail ?? "null")).toEqual({ filesRestored: 0 });
	});
});
