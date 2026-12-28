import { createHash } from "node:crypto";
import { createMockDocker, type MockDocker } from "@neo/host";
import {
	AutonomyLevel,
	decideApproval,
	NeoError,
	type ToolResultView,
	type ToolRisk,
} from "@neo/shared";
import { TRPCError } from "@trpc/server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { startTestBox } from "../../agent/test-rig.js";
import type { Context } from "../../context.js";
import { DockerServices } from "../../docker/services.js";
import { createImagePullJob } from "../../jobs/kinds/image-pull.js";
import type { JobImpl } from "../../jobs/service.js";
import { appRouter } from "../../routers/index.js";
import type { StackJobDeps } from "../../stacks/job-deps.js";
import {
	leaks,
	PLANTED,
	PLANTED_COMPOSE,
	VARIABLE,
} from "../../stacks/secrets-test-support.js";
import {
	SIMPLE_COMPOSE,
	type StackHarness,
	stackHarness,
	waitFor,
} from "../../stacks/test-support.js";
import {
	createRegistry,
	registerToolModules,
	type ToolCtx,
	ToolFailure,
} from "../registry.js";
import { buildView } from "../views/index.js";
import { createDockerTools, maskAssignments } from "./docker.js";
import { toolModules } from "./index.js";

// The Docker tools through the registry, over the mock Docker driver, the real stack service and the real routers
// (`createCaller`, so every guard of the panel applies). Calls that must not wait for a real job use a small fake caller.

const SECRET = "hunter2-very-secret-value";
const LITERAL = "literal-api-key-value-123";

let h: StackHarness;
let docker: DockerServices;
/** Whether the publishing and storage services of the panel are present (a small fake; the real ones need a gateway). */
let wired = false;
let internalNames: { label: string; service: string; port: number }[] = [];
let registry: ReturnType<typeof createRegistry>;

const fakeExposure = () => ({
	gateway: true,
	internal: internalNames.map((n) => ({
		...n,
		id: "0123456789ab",
		enabled: true,
		url: `https://${n.label}.neo`,
		ip: "172.30.0.5",
		access: { kind: "lan" },
		auth: "none",
		routeId: null,
		check: null,
	})),
	direct: null,
	lanAccess: false,
	hostnames: [],
	pendingDeploy: null,
});

beforeEach(() => {
	wired = false;
	internalNames = [];
	h = stackHarness();
	const deps = {
		db: h.db,
		secrets: h.secrets,
		roots: { projects: h.dirs.projects, state: h.dirs.state },
		proxySubnet: "172.30.0.0/16",
		lanSubnet: "172.29.0.0/16",
		lanIp: "192.168.1.50",
		clock: () => h.now.value,
		tmpDir: h.dirs.tmp,
	} as unknown as StackJobDeps;
	h.jobs.register(createImagePullJob(() => deps) as JobImpl<unknown>);
	docker = new DockerServices({
		db: h.db,
		docker: h.host.docker,
		jobs: h.jobs,
		secrets: h.secrets,
		clock: () => h.now.value,
		proxySubnet: "172.30.0.0/16",
		redeploy: async () => {},
	});
	registry = createRegistry();
	registerToolModules(registry, {}, [
		createDockerTools({ pollMs: 5, deployWaitMs: 20_000, pullWaitMs: 20_000 }),
	]);
});
afterEach(async () => {
	docker.stop();
	await h.close();
});

const context = (): Context =>
	({
		session: { id: "s1", ownerId: "owner" },
		peer: "127.0.0.1",
		ip: "127.0.0.1",
		network: "lan",
		services: {
			stacks: h.service,
			jobs: h.jobs,
			dockerServices: docker,
			...(wired
				? {
						stackMounts: {
							list: async () => ({
								volumes: [],
								mounts: [
									{
										kind: "volume",
										source: "data",
										target: "/data",
										readOnly: false,
										origin: "compose",
										exists: true,
										nas: null,
										service: "web",
									},
								],
							}),
						},
						publishing: {
							get: async () => fakeExposure(),
							addInternal: async (input: {
								label: string;
								service: string;
								port: number;
							}) => {
								internalNames.push(input);
								return fakeExposure();
							},
						},
					}
				: {}),
		},
		deps: {
			db: h.db,
			clock: () => h.now.value,
			auth: {
				isActive: () => true,
			},
		},
		csrf: { valid: () => true },
		csrfHeader: "csrf",
	}) as unknown as Context;

type Caller = ToolCtx["caller"];
const realCaller = (): Caller => appRouter.createCaller(context());

function toolCtx(over: Partial<ToolCtx> = {}): ToolCtx {
	return {
		chatId: "chat1",
		runId: "run1",
		signal: new AbortController().signal,
		caller: realCaller(),
		audit: () => undefined,
		access: () => undefined,
		machines: {
			granted: () => false,
			created: () => undefined,
			active: () => undefined,
			setActive: () => undefined,
		},
		shots: { save: async () => ({ id: "s" }) },
		ownerControls: () => false,
		emit: () => undefined,
		web: { status: () => ({ scope: null, searchesLeft: 20, fetchesLeft: 20 }) },
		...over,
	};
}

const defOf = (name: string) => {
	const def = registry.tool(name);
	if (!def) throw new Error(`no tool ${name}`);
	return def;
};

/** What the harness does: parse the input with the tool's own schema, then run it. */
async function run(
	name: string,
	raw: unknown,
	ctx: ToolCtx = toolCtx(),
): Promise<string> {
	const def = defOf(name);
	return (await def.execute(def.input.parse(raw), ctx)).text;
}

function riskOf(name: string, raw: unknown): ToolRisk {
	const def = defOf(name);
	const input = def.input.parse(raw);
	return typeof def.risk === "function" ? def.risk(input) : def.risk;
}

const settled = (name: string) =>
	waitFor(() => !h.service.busyByName().has(name), `${name} to be idle`);

const audits = () =>
	h.db.$client.prepare("select action, target from audit").all() as {
		action: string;
		target: string;
	}[];

const inline = (compose = SIMPLE_COMPOSE) => ({ kind: "inline", compose });
const HOSTNAME = {
	label: "app",
	zone: "example.com",
	service: "web",
	port: 80,
	access: { mode: "public" },
};

// ---- fakes ----

const JOB = "abcdefghijkl";
const runningJob = {
	id: JOB,
	kind: "stack.deploy",
	state: "running",
	progress: null,
	message: "working",
	steps: [],
	target: null,
	createdAt: 0,
	updatedAt: 0,
	result: null,
};
const idleDetail = {
	name: "web1",
	state: "running",
	source: "inline",
	busy: null,
	approval: null,
	containers: { up: 1, total: 1 },
};
const fake = (parts: unknown) => parts as unknown as Caller;
const never = <T>() => new Promise<T>(() => undefined);
/** An async iterable that yields `value` once and ends (a log snapshot, one piece of a job log). */
const once = (value: unknown) => ({
	[Symbol.asyncIterator]: () => {
		let sent = false;
		return {
			next: async () => {
				if (sent) return { done: true as const, value: undefined };
				sent = true;
				return { done: false as const, value };
			},
			return: async () => ({ done: true as const, value: undefined }),
		};
	},
});
const logLine = (over: Record<string, unknown> = {}) => ({
	at: 1_800_000_000_000,
	seq: 1,
	container: "c",
	name: "web1-web-1",
	service: "web",
	stream: "stdout",
	text: "line",
	level: null,
	...over,
});
/** Records that a router procedure was called, and answers `value`. */
const track = <T>(calls: string[], name: string, value: T) => {
	calls.push(name);
	return value;
};

describe("registration and risk classes", () => {
	test("the module is listed in tools/index.ts and registers every tool of the spec", () => {
		expect(toolModules.length).toBeGreaterThan(0);
		const names = registry.tools().map((t) => t.name);
		expect(names).toEqual(
			[
				"stacks_list",
				"stack_get",
				"stack_logs",
				"containers_list",
				"container_logs",
				"images_list",
				"volumes_list",
				"networks_list",
				"stack_create",
				"stack_data_move",
				"stack_update",
				"stack_deploy",
				"stack_rollback",
				"stack_power",
				"container_power",
				"image_pull",
				"volume_create",
				"stack_delete",
				"volume_delete",
				"image_prune",
				"volume_prune",
			].sort(),
		);
		// reveal and export are not tools
		expect(names.some((n) => /reveal|export/.test(n))).toBe(false);
	});

	test("reads are read, changes are safe, deletes and prunes are always", () => {
		const read = [
			["stacks_list", {}],
			["stack_get", { name: "web1" }],
			["stack_logs", { name: "web1" }],
			["containers_list", {}],
			["container_logs", { container: "abc" }],
			["images_list", {}],
			["volumes_list", {}],
			["networks_list", {}],
		] as const;
		for (const [name, input] of read) expect(riskOf(name, input)).toBe("read");
		const safe = [
			["stack_create", { name: "web1", source: inline() }],
			["stack_update", { name: "web1", compose: SIMPLE_COMPOSE }],
			["stack_deploy", { name: "web1" }],
			["stack_rollback", { name: "web1", rev: 1 }],
			["stack_power", { name: "web1", action: "stop" }],
			["container_power", { container: "abc", action: "restart" }],
			["image_pull", { ref: "busybox:1.36" }],
			["volume_create", { name: "data1" }],
		] as const;
		for (const [name, input] of safe) expect(riskOf(name, input)).toBe("safe");
		const always = [
			["stack_delete", { name: "web1" }],
			["volume_delete", { name: "data1" }],
			["image_prune", {}],
			["volume_prune", {}],
		] as const;
		for (const [name, input] of always)
			expect(riskOf(name, input)).toBe("always");
	});

	test("the always-ask rows ask at every level, with and without a grant", () => {
		for (const name of [
			"stack_delete",
			"volume_delete",
			"image_prune",
			"volume_prune",
		]) {
			const risk = defOf(name).risk;
			expect(risk).toBe("always");
			for (const level of AutonomyLevel.options)
				for (const machineGranted of [false, true])
					expect(
						decideApproval({ level, risk: risk as ToolRisk, machineGranted }),
					).toBe("ask");
		}
	});

	test("a public hostname makes stack_create and stack_update always; a private name stays safe", () => {
		const create = {
			name: "web1",
			source: inline(),
			internal: { service: "web", port: 80 },
		};
		expect(riskOf("stack_create", create)).toBe("safe");
		expect(
			riskOf("stack_create", { ...create, publicHostname: HOSTNAME }),
		).toBe("always");
		const update = {
			name: "web1",
			publishing: { internal: { service: "web", port: 80 } },
		};
		expect(riskOf("stack_update", update)).toBe("safe");
		expect(
			riskOf("stack_update", {
				name: "web1",
				publishing: { publicHostname: HOSTNAME },
			}),
		).toBe("always");
		// the always class asks at every level
		for (const level of AutonomyLevel.options)
			expect(
				decideApproval({ level, risk: "always", machineGranted: true }),
			).toBe("ask");
		expect(
			decideApproval({ level: "normal", risk: "safe", machineGranted: false }),
		).toBe("run");
	});

	test("a risk function that is handed odd input falls to the stricter class", () => {
		for (const name of ["stack_create", "stack_update"]) {
			const risk = defOf(name).risk;
			if (typeof risk !== "function") throw new Error("expected a function");
			expect(risk(undefined as never)).toBe("safe");
			const hostile = {
				get publicHostname(): never {
					throw new Error("boom");
				},
				get publishing(): never {
					throw new Error("boom");
				},
			};
			expect(risk(hostile as never)).toBe("always");
			expect(
				risk({ publicHostname: 0, publishing: { publicHostname: 0 } } as never),
			).toBe("always");
		}
	});
});

describe("reads", () => {
	test("lists stacks, containers, images, volumes and networks from the mock host", async () => {
		await run("stack_create", { name: "web1", source: inline() });
		expect(await run("stacks_list", {})).toContain("web1:");
		expect(await run("containers_list", {})).not.toBe(
			"There are no containers.",
		);
		expect(await run("images_list", {})).toContain("busybox");
		expect(await run("volumes_list", {})).toMatch(/\bunused\b|in use/);
		expect(await run("networks_list", {})).toContain("neo-proxy");
	});

	test("stack_get shows the compose file, the variables, storage, publishing and the revisions", async () => {
		await run("stack_create", {
			name: "web1",
			source: inline(),
			env: [{ key: "MODE", value: "fast" }],
		});
		// a host without the storage and publishing services leaves those parts out
		const bare = await run("stack_get", { name: "web1" });
		expect(bare).toContain("## Storage\nNot available on this host.");
		expect(bare).toContain("## Publishing\nNot available on this host.");
		wired = true;
		internalNames.push({ label: "web1", service: "web", port: 80 });
		const text = await run("stack_get", { name: "web1" });
		expect(text).toContain("Stack web1");
		expect(text).toContain("busybox:1.36");
		expect(text).toContain("MODE (plain) = fast");
		expect(text).toContain("-> /data");
		expect(text).toContain("internal web1 -> web:80");
		expect(text).toContain("No revisions yet.");
		expect(text).toContain("/docker/web1");
		// `include` limits the answer
		const only = await run("stack_get", {
			name: "web1",
			include: ["revisions"],
		});
		expect(only).not.toContain("## Compose");
	});

	test("an unknown stack is a short failure the model can read", async () => {
		await expect(run("stack_get", { name: "nope1" })).rejects.toThrow(
			ToolFailure,
		);
		await expect(run("stack_get", { name: "nope1" })).rejects.toThrow(
			"The stack nope1 does not exist",
		);
	});

	test("container logs by name, and a name that matches nothing", async () => {
		const containers = await h.host.docker.containers({ all: true });
		const first = containers[0];
		if (!first) throw new Error("the mock has no container");
		const text = await run("container_logs", {
			container: first.name,
			tail: 5,
		});
		expect(text).toMatch(/lines:|No log lines\./);
		await expect(
			run("container_logs", { container: "no-such-container" }),
		).rejects.toThrow("No container has that name or id.");
	});
});

describe("secrets are never read back", () => {
	test("where Docker is at view, stack_get gives the names and says the file takes full access", async () => {
		await run("stack_create", {
			name: "vault",
			source: inline("services:\n  web:\n    image: busybox:1.36\n"),
			env: [{ key: "PLAIN_NAME", value: "plain-value-9", secret: false }],
		});
		await realCaller().stacks.settings.update({
			name: "vault",
			patch: { hooks: { pre: ": hook-text-9", post: "" } },
		});
		// The default policy has Docker at view on Tailscale.
		const caller = appRouter.createCaller({
			...context(),
			network: "tailscale",
		}) as Caller;
		const got = await run("stack_get", { name: "vault" }, toolCtx({ caller }));
		expect(got).toContain("The file is shown only with full access.");
		expect(got).toContain("PLAIN_NAME");
		expect(got).toContain("(shown only with full access)");
		expect(got).not.toContain("plain-value-9");
		expect(got).toContain("hooks: set (shown only with full access)");
		expect(got).not.toContain("hook-text-9");
		expect(got).not.toContain("busybox:1.36\n");
	});

	test("a value set with stack_create and stack_update appears in no result, also not in compose output or errors", async () => {
		const compose = `services:
  web:
    image: busybox:1.36
    command: sleep 3600
    environment:
      DB_PASSWORD: \${DB_PASSWORD}
      API_KEY: ${LITERAL}
      MODE: \${MODE:-fast}
`;
		const seen: string[] = [];
		const note = async (name: string, input: unknown, ctx?: ToolCtx) => {
			const text = await run(name, input, ctx);
			seen.push(text);
			return text;
		};
		await note("stack_create", {
			name: "vault",
			source: inline(compose),
			env: [{ key: "DB_PASSWORD", value: SECRET, secret: true }],
		});
		await note("stack_update", {
			name: "vault",
			env: [
				{ key: "ROOT_TOKEN", value: `${SECRET}-2`, secret: false },
				{ key: "MODE", value: "slow" },
			],
		});
		const got = await note("stack_get", { name: "vault" });
		expect(got).toContain("DB_PASSWORD (secret) = [redacted]");
		expect(got).toContain("ROOT_TOKEN (secret) = [redacted]");
		expect(got).toContain("MODE (plain) = slow");
		// a literal secret in the compose text is hidden by its key
		expect(got).toContain("API_KEY: [redacted]");
		await note("stack_deploy", { name: "vault" });
		await settled("vault");
		await note("stack_logs", { name: "vault" });
		await note("stacks_list", {});
		await note("containers_list", {});
		await note("stack_power", { name: "vault", action: "restart" });
		await settled("vault");
		// an error that happens after the value was given
		await expect(
			note("stack_update", {
				name: "missing",
				env: [{ key: "X_TOKEN", value: SECRET }],
			}),
		).rejects.toThrow(/does not exist/);
		for (const text of seen) {
			expect(text).not.toContain(SECRET);
			expect(text).not.toContain(LITERAL);
		}
		// the value is stored, only never read back
		expect(
			(await realCaller().stacks.env.list({ name: "vault" })).vars.find(
				(v) => v.key === "DB_PASSWORD",
			)?.value,
		).toBeNull();
	});

	test("the compose diff of stack_update hides what stack_get hides, the values just given too", async () => {
		const compose = `services:
  web:
    image: busybox:1.36
    environment:
      API_KEY: ${LITERAL}
      SMTP_PASS: old-mail-value
`;
		await run("stack_create", { name: "vault", source: inline(compose) });
		const def = defOf("stack_update");
		const result = await def.execute(
			def.input.parse({
				name: "vault",
				compose: `${compose.replace("busybox:1.36", "busybox:1.37")}# was ${SECRET}\n`,
				env: [{ key: "DB_PASSWORD", value: SECRET, secret: true }],
			}),
			toolCtx(),
		);
		const found = JSON.stringify(
			buildView("change", "stack_update", result.text, result.facts),
		);
		expect(found).toContain('"path":"compose.yaml"');
		expect(found).toContain("busybox:1.37");
		expect(found).toContain("# was [redacted]");
		expect(found).not.toContain(SECRET);
		expect(found).not.toContain(LITERAL);
		expect(found).not.toContain("old-mail-value");
		// a call that leaves the compose file as it is has nothing to compare
		const settings = await def.execute(
			def.input.parse({ name: "vault", env: [{ key: "MODE", value: "x" }] }),
			toolCtx(),
		);
		expect(settings.facts).toBeUndefined();
	});

	test("an error message that would echo a secret is cleaned", async () => {
		const def = defOf("stack_update");
		const input = def.input.parse({
			name: "echo1",
			compose: SIMPLE_COMPOSE,
			env: [{ key: "DB_PASSWORD", value: SECRET }],
		});
		// the tool wraps what the router throws; here a TRPC-shaped error from a fake
		const failing = fake({
			stacks: {
				compose: {
					get: async () => {
						throw new TRPCError({
							code: "CONFLICT",
							message: `clash with ${SECRET} here`,
							cause: new NeoError("CONFLICT", `clash with ${SECRET} here`),
						});
					},
				},
			},
		});
		const error = await def
			.execute(input, toolCtx({ caller: failing }))
			.catch((e: unknown) => e);
		expect(error).toBeInstanceOf(ToolFailure);
		expect((error as Error).message).not.toContain(SECRET);
		expect((error as Error).message).toContain("[redacted]");
	});

	test("a value the model set is cleaned from the logs of a later call", async () => {
		await run("stack_create", {
			name: "echo2",
			source: inline(),
			env: [{ key: "SESSION_KEY", value: SECRET, secret: true }],
		});
		const stream = once({
			kind: "snapshot",
			lines: [logLine({ text: `starting with ${SECRET} and again ${SECRET}` })],
		});
		const caller = fake({
			docker: { logs: { stream: async () => stream } },
			stacks: { env: { list: async () => ({ vars: [] }) } },
		});
		const out = await run("stack_logs", { name: "echo2" }, toolCtx({ caller }));
		expect(out).toContain("starting with [redacted] and again [redacted]");
		expect(out).not.toContain(SECRET);
	});

	test("a stack's own secret values (supplied by the server) are cleaned from logs and text", async () => {
		const own = "owner-set-secret-ZZZ";
		const withValues = createRegistry();
		registerToolModules(withValues, {}, [
			createDockerTools({ pollMs: 5, secretValues: () => [own] }),
		]);
		const def = withValues.tool("stack_logs");
		if (!def) throw new Error("missing");
		const stream = once({
			kind: "snapshot",
			lines: [
				logLine({
					text: `connected with ${own} ok; password=abc12345 and DB_PASSWORD=plain-literal`,
				}),
			],
		});
		const caller = fake({
			docker: { logs: { stream: async () => stream } },
			stacks: {
				env: {
					list: async () => ({
						vars: [{ key: "DB_PASSWORD", kind: "secret", value: null }],
					}),
				},
			},
		});
		const out = (
			await def.execute(def.input.parse({ name: "web1" }), toolCtx({ caller }))
		).text;
		expect(out).not.toContain(own);
		expect(out).not.toContain("abc12345");
		expect(out).not.toContain("plain-literal");
		expect(out).toContain("connected with [redacted] ok");
	});

	test("container_logs of a stack's container applies the stack's secret values and secret keys, like stack_logs", async () => {
		const own = "owner-set-secret-ZZZ";
		const withValues = createRegistry();
		const asked: string[] = [];
		registerToolModules(withValues, {}, [
			createDockerTools({
				pollMs: 5,
				secretValues: (stack) => {
					asked.push(stack);
					return stack === "web1" ? [own] : [];
				},
			}),
		]);
		const def = withValues.tool("container_logs");
		if (!def) throw new Error("missing");
		const caller = fake({
			docker: {
				containers: {
					list: async () => [
						{ id: "c".repeat(64), name: "web1-web-1", stack: "web1" },
						{ id: "d".repeat(64), name: "loose-1", stack: null },
					],
				},
				logs: {
					stream: async () =>
						once({
							kind: "snapshot",
							lines: [
								logLine({
									text: `connected with ${own} ok; DB_PASSWORD=plain-literal`,
								}),
							],
						}),
				},
			},
			stacks: {
				env: {
					list: async () => ({
						vars: [{ key: "DB_PASSWORD", kind: "secret", value: null }],
					}),
				},
			},
		});
		const out = (
			await def.execute(
				def.input.parse({ container: "web1-web-1" }),
				toolCtx({ caller }),
			)
		).text;
		expect(asked).toContain("web1");
		expect(out).not.toContain(own);
		expect(out).not.toContain("plain-literal");
		expect(out).toContain("connected with [redacted] ok");
		expect(out).toContain("DB_PASSWORD=[redacted]");
	});

	test("container_logs of a container with no stack still works and reads no variables", async () => {
		const listed: string[] = [];
		const caller = fake({
			docker: {
				containers: {
					list: async () => [
						{ id: "d".repeat(64), name: "loose-1", stack: null },
					],
				},
				logs: {
					stream: async () =>
						once({ kind: "snapshot", lines: [logLine({ text: "hello" })] }),
				},
			},
			stacks: {
				env: {
					list: async () => {
						listed.push("env");
						return { vars: [] };
					},
				},
			},
		});
		const out = await run(
			"container_logs",
			{ container: "loose-1" },
			toolCtx({ caller }),
		);
		expect(out).toContain("hello");
		expect(listed).toEqual([]);
	});

	test("no tool says a password of the file, wherever the file holds it", async () => {
		await h.jobs.startup();
		const env = [{ key: "DB", value: VARIABLE, secret: true }];
		const seen = [
			await run("stack_create", {
				name: "vault",
				source: inline(PLANTED_COMPOSE),
				env,
			}),
			await run("stack_update", { name: "vault", compose: PLANTED_COMPOSE }),
			await run("stack_get", { name: "vault" }),
		];
		await h.service.requestAutoDeploy("vault", "webhook");
		await settled("vault");
		// it waits for the owner now
		seen.push(
			await run("stack_get", { name: "vault" }),
			await run("stacks_list", {}),
		);
		for (const text of seen) expect(leaks(text)).toEqual([]);
		expect(seen[2]).toContain("o: addr=192.168.1.9,username=user,password=");
		expect(seen[2]).toContain("loki-url: http://");
		expect(seen[3]).toContain("WAITING FOR THE OWNER'S APPROVAL");
	});

	test("stack_get gives no hash of the file, and stack_update takes its read id", async () => {
		await run("stack_create", {
			name: "vault",
			source: inline(PLANTED_COMPOSE),
		});
		const shown = await run("stack_get", { name: "vault" });
		const { text } = await realCaller().stacks.compose.get({ name: "vault" });
		expect(shown).not.toContain(
			createHash("sha256").update(text).digest("hex"),
		);
		const readId = /read id ([a-f0-9]{64})/.exec(shown)?.[1];
		expect(readId).toBeDefined();
		await expect(
			run("stack_update", {
				name: "vault",
				compose: SIMPLE_COMPOSE,
				readId: "0".repeat(64),
			}),
		).rejects.toThrow("changed since you read it");
		expect(
			await run("stack_update", {
				name: "vault",
				compose: SIMPLE_COMPOSE,
				readId,
			}),
		).toContain("compose: saved as the draft");
	});

	test("a hidden value is never saved over the real one", async () => {
		await run("stack_create", {
			name: "vault",
			source: inline(PLANTED_COMPOSE),
		});
		const masked = PLANTED_COMPOSE.split(PLANTED).join("[redacted]");
		await expect(
			run("stack_update", { name: "vault", compose: masked }),
		).rejects.toThrow(
			// its text is only saved whole, so no other tool helps
			/^(?!.*files_edit).*Not saved.*\[redacted\].*Ask the owner/,
		);
		await expect(
			run("stack_update", {
				name: "vault",
				env: [{ key: "DB", value: "[redacted]" }],
			}),
		).rejects.toThrow("Not saved");
		await expect(
			run("stack_create", { name: "other", source: inline(masked) }),
		).rejects.toThrow("Not saved");
		expect(
			(await realCaller().stacks.compose.get({ name: "vault" })).text,
		).toBe(PLANTED_COMPOSE);
	});

	test("maskAssignments hides secret-looking keys and keeps references and file paths", () => {
		const text = [
			"  environment:",
			"    DB_PASSWORD: s3cret",
			'    - "API_KEY=abc"',
			`    - TOKEN=${"$"}{TOKEN}`,
			"    PASSWORD_FILE: /run/secrets/pw",
			"    MODE: fast",
			"    CUSTOM: hidden-by-name",
		].join("\n");
		const out = maskAssignments(text, new Set(["CUSTOM"]));
		expect(out).toContain("DB_PASSWORD: [redacted]");
		expect(out).toContain("API_KEY=[redacted]");
		expect(out).toContain(`- TOKEN=${"$"}{TOKEN}`);
		expect(out).toContain("PASSWORD_FILE: /run/secrets/pw");
		expect(out).toContain("MODE: fast");
		expect(out).toContain("CUSTOM: [redacted]");
	});
});

describe("the public deploy key of a git stack", () => {
	const KEY = {
		publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPUBLIC neo-web1@neo",
		fingerprint: "SHA256:abc123",
	};
	const keyLine = `Deploy key (add as a read-only deploy key in the repository): ${KEY.publicKey}, fingerprint ${KEY.fingerprint}`;
	const env = { list: async () => ({ vars: [], missing: [], dirty: false }) };

	test("stack_get shows the public key of a git stack that has one, and no line without a key", async () => {
		await run("stack_create", { name: "web1", source: inline() });
		const real = await realCaller().stacks.get({ name: "web1" });
		const withKey = fake({
			stacks: {
				get: async () => ({ ...real, source: "git", deployKey: KEY }),
				env,
			},
		});
		const text = await run(
			"stack_get",
			{ name: "web1", include: ["env"] },
			toolCtx({ caller: withKey }),
		);
		expect(text).toContain(keyLine);
		const noKey = fake({
			stacks: {
				get: async () => ({ ...real, source: "git", deployKey: null }),
				env,
			},
		});
		const bare = await run(
			"stack_get",
			{ name: "web1", include: ["env"] },
			toolCtx({ caller: noKey }),
		);
		expect(bare).not.toContain("Deploy key (");
	});

	test("stack_create of a git stack with a deploy key says the public key and that the owner must add it first", async () => {
		await run("stack_create", { name: "web1", source: inline() });
		const real = await realCaller().stacks.get({ name: "web1" });
		const caller = fake({
			stacks: {
				create: async () => ({ name: "web1", jobId: null }),
				get: async () => ({ ...real, source: "git", deployKey: KEY }),
			},
		});
		const text = await run(
			"stack_create",
			{
				name: "web1",
				source: {
					kind: "git",
					url: "https://github.com/example/app.git",
					auth: "deployKey",
				},
			},
			toolCtx({ caller }),
		);
		expect(text).toContain("Created the stack web1 (git)");
		expect(text).toContain(keyLine);
		expect(text).toContain("not deployed yet");
	});
});

describe("stack_create and stack_update", () => {
	test("creates a stack without deploying it, and deploys when asked", async () => {
		const made = await run("stack_create", { name: "web1", source: inline() });
		expect(made).toContain("Created the stack web1");
		expect(made).toContain("not deployed yet");
		expect(
			await realCaller().stacks.revisions({ name: "web1", limit: 5 }),
		).toEqual([]);
		const both = await run("stack_create", {
			name: "web2",
			source: inline(),
			deploy: true,
		});
		expect(both).toContain("succeeded");
		await settled("web2");
		expect(
			(await realCaller().stacks.revisions({ name: "web2", limit: 5 }))[0]
				?.result,
		).toBe("succeeded");
	});

	test("create-and-deploy of a stack that carries a risk flag leaves it for the owner", async () => {
		const risky = `${SIMPLE_COMPOSE}    privileged: true\n`;
		const text = await run("stack_create", {
			name: "risky1",
			source: inline(risky),
			deploy: true,
		});
		expect(text).toContain("waiting for your approval in the panel");
		expect(text).toContain("/docker/risky1");
		expect(text).toContain("privileged");
		expect(
			await realCaller().stacks.revisions({ name: "risky1", limit: 5 }),
		).toEqual([]);
	});

	test("stack_create takes no ticks: what the model adds to its input is dropped", () => {
		const parsed = defOf("stack_create").input.parse({
			name: "risky2",
			source: inline(`${SIMPLE_COMPOSE}    privileged: true\n`),
			deploy: true,
			acknowledge: ["privileged"],
			review: {
				acknowledge: ["privileged"],
				riskKeys: ["privileged|web|true"],
			},
		});
		expect(parsed).not.toHaveProperty("acknowledge");
		expect(parsed).not.toHaveProperty("review");
	});

	test("a name that already exists and a bad source are refused with a sentence", async () => {
		await run("stack_create", { name: "web1", source: inline() });
		await expect(
			run("stack_create", { name: "web1", source: inline() }),
		).rejects.toThrow("A stack named web1 already exists");
		expect(() =>
			defOf("stack_create").input.parse({
				name: "web3",
				source: { kind: "inline", compose: "" },
			}),
		).toThrow();
	});

	test("a private name is added once; without the publishing service it is a short failure", async () => {
		await run("stack_create", { name: "web1", source: inline() });
		const update = {
			name: "web1",
			publishing: { internal: { service: "web", port: 80 } },
		};
		await expect(run("stack_update", update)).rejects.toThrow(
			"Docker is not enabled",
		);
		wired = true;
		expect(await run("stack_update", update)).toContain(
			"internal name web1 -> web:80",
		);
		expect(await run("stack_update", update)).toContain("already there");
		expect(internalNames).toHaveLength(1);
	});

	test("stack_update saves the compose draft, is idempotent, reports issues, and does not deploy", async () => {
		await run("stack_create", { name: "web1", source: inline() });
		const edited = SIMPLE_COMPOSE.replace("1.36", "1.37");
		const first = await run("stack_update", { name: "web1", compose: edited });
		expect(first).toContain("compose: saved as the draft");
		expect(first).toContain("stack_deploy");
		const again = await run("stack_update", { name: "web1", compose: edited });
		expect(again).toContain("compose: unchanged");
		expect((await realCaller().stacks.compose.get({ name: "web1" })).text).toBe(
			edited,
		);
		expect(
			await realCaller().stacks.revisions({ name: "web1", limit: 5 }),
		).toEqual([]);
		// a stale base is refused
		await expect(
			run("stack_update", {
				name: "web1",
				compose: `${edited}# more\n`,
				readId: "0".repeat(64),
			}),
		).rejects.toThrow("The file changed since you read it");
		// a risk flag in the draft is reported, not hidden
		const flagged = await run("stack_update", {
			name: "web1",
			compose: `${edited}    privileged: true\n`,
		});
		expect(flagged).toContain("risk flags: privileged");
	});

	test("the card of stack_update says to a person that it is a draft, and what needs approval", async () => {
		await run("stack_create", { name: "web1", source: inline() });
		const def = defOf("stack_update");
		const card = async (compose: string) => {
			const { text, facts } = await def.execute(
				def.input.parse({ name: "web1", compose }),
				toolCtx(),
			);
			return buildView("change", "stack_update", text, facts);
		};
		expect(await card(SIMPLE_COMPOSE.replace("1.36", "1.37"))).toMatchObject({
			said: ["Saved as a draft. It runs when you deploy it."],
			stack: "web1",
		});
		const flagged = await card(`${SIMPLE_COMPOSE}    privileged: true\n`);
		expect(flagged).toMatchObject({
			said: [
				"Saved as a draft. It needs your approval before it can run.",
				"Needs your approval: Runs privileged.",
			],
		});
		expect(flagged).not.toHaveProperty("notes");
		const broken = await card(
			`${SIMPLE_COMPOSE}    volumes:\n      - /mnt/neo/nothing:/data\n`,
		);
		expect(broken).toMatchObject({
			said: ["Saved as a draft. It has errors and will not deploy."],
		});
		expect(broken).toHaveProperty("warnings.0");
	});

	test("stack_update sets variables and settings; hooks and LAN access are not part of the input", async () => {
		await run("stack_create", { name: "web1", source: inline() });
		const text = await run("stack_update", {
			name: "web1",
			env: [{ key: "PORT", value: "8080" }],
			settings: {
				description: "my web",
				restartPolicy: "always",
				tags: ["lab"],
			},
		});
		expect(text).toContain("variable PORT set (plain)");
		expect(text).toContain("settings: description, restartPolicy, tags");
		const detail = await realCaller().stacks.get({ name: "web1" });
		expect(detail.description).toBe("my web");
		expect(detail.restartPolicy).toBe("always");
		const shape = JSON.stringify(
			(
				defOf("stack_update").input as unknown as {
					toJSONSchema?: () => unknown;
				}
			).toJSONSchema?.() ?? {},
		);
		expect(shape).not.toContain("lanAccess");
		expect(shape).not.toContain("hooks");
		expect(() => defOf("stack_update").input.parse({ name: "web1" })).toThrow();
	});

	test("a stack whose compose file lives in a folder cannot be edited here", async () => {
		const caller = fake({
			stacks: {
				compose: {
					get: async () => ({
						text: "x",
						sha256: "a".repeat(64),
						readOnly: true,
					}),
				},
			},
		});
		await expect(
			run(
				"stack_update",
				{ name: "web1", compose: "services: {}" },
				toolCtx({ caller }),
			),
		).rejects.toThrow(/folder or repository/);
	});
});

describe("stack_deploy and the approval gates", () => {
	test("deploys a plain stack and says how it went", async () => {
		await run("stack_create", { name: "web1", source: inline() });
		const def = defOf("stack_deploy");
		const { text, facts } = await def.execute(
			def.input.parse({ name: "web1", message: "first" }),
			toolCtx(),
		);
		expect(text).toContain("Deploy of web1 (revision 1) succeeded.");
		expect(facts?.job).toMatchObject({
			state: "done",
			id: expect.any(String),
		});
		expect(facts?.job?.steps?.length).toBeGreaterThan(0);
		// for the person under the card: what runs now, and the way to the stack
		expect(buildView("job", "stack_deploy", text, facts)).toMatchObject({
			kind: "job",
			said: ["Running, 1 of 1 containers up."],
			stack: "web1",
		});
		await settled("web1");
		const revisions = await realCaller().stacks.revisions({
			name: "web1",
			limit: 5,
		});
		expect(revisions[0]).toMatchObject({
			rev: 1,
			result: "succeeded",
			message: "first",
		});
	});

	test("a deploy that leaves a stack partly up carries that as a warning, not as good news", async () => {
		await run("stack_create", { name: "web1", source: inline() });
		const real = realCaller();
		const caller = fake({
			jobs: real.jobs,
			boxes: real.boxes,
			stacks: {
				get: async (input: { name: string }) => ({
					...(await real.stacks.get(input)),
					state: "partial",
					containers: { up: 1, total: 2 },
				}),
				compose: {
					get: (input: { name: string }) => real.stacks.compose.get(input),
					validate: (input: { name: string; text: string }) =>
						real.stacks.compose.validate(input),
				},
				deploy: (input: Parameters<typeof real.stacks.deploy>[0]) =>
					real.stacks.deploy(input),
			},
		});
		const def = defOf("stack_deploy");
		const { text, facts } = await def.execute(
			def.input.parse({ name: "web1" }),
			toolCtx({ caller }),
		);
		const view = buildView("job", "stack_deploy", text, facts);
		expect(view).toMatchObject({
			state: "done",
			warnings: ["Stack web1 is partial, 1 of 2 containers up."],
		});
		expect(view).not.toHaveProperty("said");
		await settled("web1");
	});

	test("a revision with a risk flag is not deployed: the owner approves it in the panel", async () => {
		await run("stack_create", {
			name: "risky1",
			source: inline(`${SIMPLE_COMPOSE}    privileged: true\n`),
		});
		const def = defOf("stack_deploy");
		const { text, facts } = await def.execute(
			def.input.parse({ name: "risky1" }),
			toolCtx(),
		);
		expect(text).toContain("waiting for your approval in the panel");
		expect(text).toContain("/docker/risky1");
		expect(text).toContain("privileged");
		expect(buildView("job", "stack_deploy", text, facts)).toEqual({
			kind: "job",
			state: "approval",
			steps: [],
			said: [
				"It is waiting for your approval. Open the stack, look at the revision and approve it there.",
				"Needs your approval: Runs privileged.",
			],
			stack: "risky1",
		});
		expect(
			await realCaller().stacks.revisions({ name: "risky1", limit: 5 }),
		).toEqual([]);
		expect(audits().some((a) => a.action === "stack.deploy")).toBe(false);
	});

	test("an acknowledgement in the input is refused and nothing is deployed", async () => {
		await run("stack_create", { name: "web1", source: inline() });
		await expect(
			run("stack_deploy", { name: "web1", acknowledge: ["privileged"] }),
		).rejects.toThrow(/cannot acknowledge risks/);
		expect(
			await realCaller().stacks.revisions({ name: "web1", limit: 5 }),
		).toEqual([]);
		// no deploy ever carries an acknowledgement in its audit row
		await run("stack_deploy", { name: "web1" });
		await settled("web1");
		expect(
			audits().filter(
				(a) => a.action === "stack.deploy" && a.target.includes("acknowledged"),
			),
		).toEqual([]);
	});

	test("a draft that already waits for approval (a git revision) is not deployed", async () => {
		const calls: string[] = [];
		const caller = fake({
			stacks: {
				get: async () => ({
					...idleDetail,
					approval: {
						risks: ["privileged"],
						details: [],
						token: "t",
						at: 1,
						commit: "abc",
					},
				}),
				deploy: async () => {
					calls.push("deploy");
					return { jobId: JOB, rev: 2 };
				},
			},
		});
		const text = await run(
			"stack_deploy",
			{ name: "web1" },
			toolCtx({ caller }),
		);
		expect(text).toContain("waiting for your approval in the panel");
		expect(text).toContain("/docker/web1");
		expect(calls).toEqual([]);
	});

	test("a git revision that the deploy job parks for approval is reported as waiting", async () => {
		let reads = 0;
		const caller = fake({
			stacks: {
				get: async () => {
					reads += 1;
					return reads === 1
						? { ...idleDetail, source: "git" }
						: {
								...idleDetail,
								source: "git",
								approval: {
									risks: ["docker_socket"],
									details: [],
									token: "t",
									at: 1,
									commit: "abc",
								},
							};
				},
				deploy: async () => ({ jobId: JOB, rev: 2 }),
			},
			jobs: { get: async () => ({ ...runningJob, state: "succeeded" }) },
		});
		const def = defOf("stack_deploy");
		const { text, facts } = await def.execute(
			def.input.parse({ name: "web1" }),
			toolCtx({ caller }),
		);
		// the job ended well, but nothing was deployed: the answer must not say it succeeded
		expect(text).not.toContain("succeeded");
		expect(text).toContain("waiting for your approval in the panel");
		expect(text).toContain("docker_socket");
		// nor the card: the job is not done and not waiting to start, it waits for the owner
		expect(facts?.job?.state).toBe("approval");
	});

	test("a rollback that parks for the owner is reported as waiting, not as done", async () => {
		let reads = 0;
		const approval = {
			risks: ["bind_outside_roots"],
			details: [],
			token: "t",
			at: 1,
			commit: null,
		};
		const caller = fake({
			stacks: {
				get: async () => {
					reads += 1;
					return reads === 1 ? idleDetail : { ...idleDetail, approval };
				},
				filesRestorePlan: async () => ({ versioned: false, total: 0 }),
				rollback: async () => ({ jobId: JOB, rev: 4 }),
			},
			jobs: { get: async () => ({ ...runningJob, state: "succeeded" }) },
		});
		const text = await run(
			"stack_rollback",
			{ name: "web1", rev: 1 },
			toolCtx({ caller }),
		);
		expect(text).not.toContain("succeeded");
		expect(text).toContain("waiting for your approval in the panel");
	});

	test("compose errors are returned as the reason, nothing is deployed", async () => {
		await run("stack_create", { name: "bad1", source: inline("services: [") });
		const text = await run("stack_deploy", { name: "bad1" });
		expect(text).toContain("Not deployed");
		expect(
			await realCaller().stacks.revisions({ name: "bad1", limit: 5 }),
		).toEqual([]);
	});

	test("a failed deploy comes back with the job's message and log, not as a throw", async () => {
		const caller = fake({
			stacks: {
				get: async () => idleDetail,
				compose: {
					get: async () => ({
						text: "services: {}",
						sha256: "a".repeat(64),
						readOnly: false,
					}),
					validate: async () => ({
						ok: true,
						issues: [],
						risks: [],
						services: [],
						variables: [],
					}),
				},
				deploy: async () => ({ jobId: JOB, rev: 3 }),
			},
			jobs: {
				get: async () => ({
					...runningJob,
					state: "failed",
					message: "image not found",
				}),
				logTail: async () =>
					once({ lines: ["pulling x", "denied"], nextLine: 2, final: true }),
			},
		});
		const text = await run(
			"stack_deploy",
			{ name: "web1" },
			toolCtx({ caller }),
		);
		expect(text).toContain("did not finish (failed): image not found");
		expect(text).toContain("denied");
	});

	test("rollback deploys an earlier revision; power starts and stops", async () => {
		await run("stack_create", { name: "web1", source: inline() });
		await run("stack_deploy", { name: "web1" });
		await settled("web1");
		await run("stack_update", {
			name: "web1",
			compose: SIMPLE_COMPOSE.replace("1.36", "1.37"),
		});
		await run("stack_deploy", { name: "web1" });
		await settled("web1");
		const back = await run("stack_rollback", { name: "web1", rev: 1 });
		expect(back).toContain("Rollback of web1 to revision 1");
		expect(back).toContain("succeeded");
		await expect(
			run("stack_rollback", { name: "web1", rev: 99 }),
		).rejects.toThrow("has no revision 99");
		expect(
			await run("stack_power", { name: "web1", action: "stop" }),
		).toContain("succeeded");
		expect(
			await run("stack_power", { name: "web1", action: "start" }),
		).toContain("succeeded");
	});
});

// final review I-2: a rollback that deletes or replaces stack files asks the owner, like files_delete does
describe("stack_rollback and the stack's files", () => {
	const PLAN = {
		versioned: true,
		note: null,
		replace: ["app/main.txt"],
		create: ["old.txt"],
		delete: ["new.txt", "notes/todo.md"],
		total: 4,
	};
	const planCaller = (calls: string[], plan: unknown) =>
		fake({
			stacks: {
				get: async () => idleDetail,
				filesRestorePlan: async (input: unknown) => {
					calls.push(`plan ${JSON.stringify(input)}`);
					return plan;
				},
				rollback: async () => track(calls, "rollback", { jobId: JOB, rev: 3 }),
			},
			jobs: {
				get: async () => ({ ...runningJob, state: "succeeded" }),
				logTail: async () => once({ lines: [], nextLine: 0, final: true }),
			},
		});

	test("restoreFiles makes the call always ask; without it the rollback stays safe", () => {
		expect(riskOf("stack_rollback", { name: "web1", rev: 1 })).toBe("safe");
		expect(
			riskOf("stack_rollback", { name: "web1", rev: 1, restoreFiles: false }),
		).toBe("safe");
		expect(
			riskOf("stack_rollback", { name: "web1", rev: 1, restoreFiles: true }),
		).toBe("always");
		for (const level of AutonomyLevel.options)
			expect(
				decideApproval({ level, risk: "always", machineGranted: true }),
			).toBe("ask");
	});

	test("a rollback that would delete or replace files is refused without restoreFiles, before any job starts", async () => {
		const calls: string[] = [];
		// a result, not a failure: the file names come from the stack folder, so they travel only in a (fenced) result
		const text = await run(
			"stack_rollback",
			{ name: "web1", rev: 1 },
			toolCtx({ caller: planCaller(calls, PLAN) }),
		);
		expect(text).toContain("Not rolled back");
		expect(text).toContain(
			"replaces 1, creates 1 and deletes 2 files of the stack web1",
		);
		for (const path of ["app/main.txt", "old.txt", "new.txt", "notes/todo.md"])
			expect(text).toContain(path);
		expect(text).toContain("restoreFiles: true");
		expect(calls).toEqual([`plan ${JSON.stringify({ name: "web1", rev: 1 })}`]);
	});

	test("a plan cut at its limit says how many more files there are", async () => {
		const text = await run(
			"stack_rollback",
			{ name: "web1", rev: 1 },
			toolCtx({ caller: planCaller([], { ...PLAN, total: 10 }) }),
		);
		expect(text).toContain("and 6 more");
	});

	test("with restoreFiles the same rollback runs", async () => {
		const calls: string[] = [];
		const text = await run(
			"stack_rollback",
			{ name: "web1", rev: 1, restoreFiles: true },
			toolCtx({ caller: planCaller(calls, PLAN) }),
		);
		expect(text).toContain("Rollback of web1 to revision 1");
		expect(calls).toContain("rollback");
	});

	test("a rollback that touches no files runs without the flag", async () => {
		for (const plan of [
			{ ...PLAN, replace: [], create: [], delete: [], total: 0 },
			{
				versioned: false,
				note: "Files are not versioned for this kind of stack",
				replace: [],
				create: [],
				delete: [],
				total: 0,
			},
		]) {
			const calls: string[] = [];
			const text = await run(
				"stack_rollback",
				{ name: "web1", rev: 1 },
				toolCtx({ caller: planCaller(calls, plan) }),
			);
			expect(text).toContain("Rollback of web1 to revision 1");
			expect(calls).toContain("rollback");
		}
	});
});

describe("containers, images and volumes", () => {
	test("container_power, image_pull and volume_create", async () => {
		const containers = await h.host.docker.containers({ all: true });
		const first = containers[0];
		if (!first) throw new Error("the mock has no container");
		expect(
			await run("container_power", {
				container: first.name,
				action: "restart",
			}),
		).toContain("restart done");
		const pull = defOf("image_pull");
		const pulled = await pull.execute(
			pull.input.parse({ ref: "busybox:1.36" }),
			toolCtx(),
		);
		expect(pulled.text).toContain("succeeded");
		expect(pulled.facts?.job).toMatchObject({ state: "done" });
		expect(await run("volume_create", { name: "scratch1" })).toContain(
			"Created the local volume",
		);
		expect(await run("volumes_list", {})).toContain("scratch1");
		expect(() =>
			defOf("image_pull").input.parse({ ref: "-bad" }),
		).not.toThrow();
		await expect(run("image_pull", { ref: "-bad" })).rejects.toThrow(
			/input was refused/,
		);
	});

	test("volume_delete removes one volume and needs no typed confirmation from the model", async () => {
		await run("volume_create", { name: "scratch1" });
		expect(await run("volume_delete", { name: "scratch1" })).toContain(
			"Deleted the volume scratch1",
		);
		expect(await run("volumes_list", {})).not.toContain("scratch1");
		await expect(run("volume_delete", { name: "scratch1" })).rejects.toThrow(
			"No such volume",
		);
	});

	test("volume_prune with names removes only those, and never a volume of a stack", async () => {
		await run("volume_create", { name: "scratch1" });
		await run("volume_create", { name: "scratch2" });
		const owned = (await realCaller().docker.volumes.list()).find(
			(v) => v.stack !== null,
		);
		const names = ["scratch1", ...(owned ? [owned.name] : []), "ghost1"];
		const text = await run("volume_prune", { names });
		expect(text).toContain("Deleted 1 volumes: scratch1");
		expect(text).toContain("Not deleted");
		expect(text).toContain("ghost1");
		const left = await run("volumes_list", {});
		expect(left).toContain("scratch2");
		expect(left).not.toContain("scratch1");
		if (owned) expect(left).toContain(owned.name);
	});

	test("volume_prune without names removes the unused volumes of no stack and keeps the others", async () => {
		await run("volume_create", { name: "scratch1" });
		const before = await realCaller().docker.volumes.list();
		const text = await run("volume_prune", {});
		expect(text).toContain("scratch1");
		const after = await realCaller().docker.volumes.list();
		expect(after.some((v) => v.name === "scratch1")).toBe(false);
		for (const v of before.filter(
			(x) => x.stack !== null || x.inUse || x.nfs || x.backup?.enabled,
		))
			expect(after.some((x) => x.name === v.name)).toBe(true);
	});

	test("volume_prune skips a volume the router refuses as in use, but lets every other error through (a stale login stays the recent-login error)", async () => {
		const volume = (name: string) => ({
			name,
			driver: "local",
			sizeBytes: 1,
			stack: null,
			inUse: false,
			nfs: null,
			backup: null,
		});
		const removed: string[] = [];
		const make = (refuse: (name: string) => unknown) =>
			fake({
				docker: {
					volumes: {
						list: async () => [volume("keep1"), volume("gone1")],
						remove: async (input: { name: string }) => {
							const error = refuse(input.name);
							if (error) throw error;
							removed.push(input.name);
							return { ok: true };
						},
					},
				},
			});
		const conflict = new TRPCError({
			code: "CONFLICT",
			message: "in use",
			cause: new NeoError("CONFLICT", "in use"),
		});
		const text = await run(
			"volume_prune",
			{},
			toolCtx({ caller: make((n) => (n === "keep1" ? conflict : undefined)) }),
		);
		expect(text).toContain("Deleted 1 volumes: gone1");
		expect(text).toContain("keep1");
		expect(removed).toEqual(["gone1"]);
	});

	test("volume_prune skips a volume that vanished between the list and the remove, and still lists what it deleted", async () => {
		const volume = (name: string) => ({
			name,
			driver: "local",
			sizeBytes: 1,
			stack: null,
			inUse: false,
			nfs: null,
			backup: null,
		});
		const removed: string[] = [];
		const caller = fake({
			docker: {
				volumes: {
					list: async () => [volume("one"), volume("vanished"), volume("two")],
					remove: async (input: { name: string }) => {
						if (input.name === "vanished")
							throw new TRPCError({
								code: "NOT_FOUND",
								message: "No such volume",
								cause: new NeoError("NOT_FOUND", "No such volume"),
							});
						removed.push(input.name);
						return { ok: true };
					},
				},
			},
		});
		const text = await run("volume_prune", {}, toolCtx({ caller }));
		expect(text).toContain("Deleted 2 volumes: one, two");
		expect(text).toContain("vanished");
		expect(removed).toEqual(["one", "two"]);
	});

	test("image_prune reports what went", async () => {
		expect(await run("image_prune", { all: false })).toMatch(
			/^Removed \d+ images, freed /,
		);
		expect(await run("image_prune", { all: true })).toMatch(
			/^Removed \d+ images, freed /,
		);
	});

	test("stack_delete removes the stack once its job ended", async () => {
		await run("stack_create", {
			name: "gone1",
			source: inline(),
			deploy: true,
		});
		await settled("gone1");
		const text = await run("stack_delete", { name: "gone1" });
		expect(text).toContain("Delete of gone1 succeeded.");
		await waitFor(
			async () =>
				!(await realCaller().stacks.list()).some((s) => s.name === "gone1"),
			"the stack to be gone",
		);
		// the typed confirmation is the stack's name, supplied by the tool
		expect(
			audits().some((a) => a.action === "stack.delete" && a.target === "gone1"),
		).toBe(true);
	});
});

describe("logs cap and abort", () => {
	const snapshotOf = (count: number, text: (i: number) => string) =>
		once({
			kind: "snapshot",
			lines: Array.from({ length: count }, (_, i) =>
				logLine({ at: 1_800_000_000_000 + i, seq: i, text: text(i) }),
			),
		});

	test("a huge log is cut to the newest lines that fit, and long lines are cut", async () => {
		const caller = fake({
			docker: {
				logs: {
					stream: async () =>
						snapshotOf(500, (i) => `${i} ${"x".repeat(1000)}`),
				},
			},
			stacks: { env: { list: async () => ({ vars: [] }) } },
		});
		const text = await run(
			"stack_logs",
			{ name: "web1", tail: 500 },
			toolCtx({ caller }),
		);
		expect(text.length).toBeLessThan(21_000);
		expect(text).toMatch(/The newest \d+ of 500 lines/);
		expect(text).toContain("499 x");
		expect(text).not.toContain("\n0 x");
		expect(text).not.toContain("x".repeat(400));
		// more lines than the tool allows are refused by the input
		expect(() =>
			defOf("stack_logs").input.parse({ name: "web1", tail: 501 }),
		).toThrow();
		expect(() =>
			defOf("container_logs").input.parse({ container: "a", tail: 0 }),
		).toThrow();
	});

	test("stack_logs filters by service", async () => {
		const caller = fake({
			docker: {
				logs: { stream: async () => snapshotOf(3, (i) => `line ${i}`) },
			},
			stacks: { env: { list: async () => ({ vars: [] }) } },
		});
		const text = await run(
			"stack_logs",
			{ name: "web1", service: "db" },
			toolCtx({ caller }),
		);
		expect(text).toBe("No log lines.");
	});

	test("logs end when the run stops, and the stream is closed", async () => {
		let closed = false;
		const stream = {
			[Symbol.asyncIterator]: () => ({
				next: () => never<IteratorResult<unknown>>(),
				return: async () => {
					closed = true;
					return { done: true as const, value: undefined };
				},
			}),
		};
		const caller = fake({
			docker: { logs: { stream: async () => stream } },
			stacks: { env: { list: async () => ({ vars: [] }) } },
		});
		const abort = new AbortController();
		setTimeout(() => abort.abort(), 30);
		const started = Date.now();
		const text = await run(
			"stack_logs",
			{ name: "web1" },
			toolCtx({ caller, signal: abort.signal }),
		);
		expect(Date.now() - started).toBeLessThan(1500);
		expect(text).toContain("Stopped");
		await waitFor(() => closed, "the stream to be closed");
	});

	test("a call that was stopped before it began does nothing", async () => {
		const calls: string[] = [];
		const caller = fake({
			docker: {
				logs: {
					stream: async () =>
						track(
							calls,
							"stream",
							snapshotOf(1, () => "x"),
						),
				},
			},
		});
		const abort = new AbortController();
		abort.abort();
		const text = await run(
			"stack_logs",
			{ name: "web1" },
			toolCtx({ caller, signal: abort.signal }),
		);
		expect(text).toContain("Stopped");
		expect(calls).toEqual([]);
	});
});

describe("abort while a job runs", () => {
	const jobCaller = (calls: string[]) =>
		fake({
			stacks: {
				get: async () => idleDetail,
				compose: {
					get: async () => ({
						text: "services: {}",
						sha256: "a".repeat(64),
						readOnly: false,
					}),
					validate: async () => ({
						ok: true,
						issues: [],
						risks: [],
						services: [],
						variables: [],
					}),
				},
				deploy: async () => track(calls, "deploy", { jobId: JOB, rev: 2 }),
				// a rollback that leaves the files alone (final I-2)
				filesRestorePlan: async () => ({
					versioned: false,
					note: "Files are not versioned for this kind of stack",
					replace: [],
					create: [],
					delete: [],
					total: 0,
				}),
				rollback: async () => track(calls, "rollback", { jobId: JOB, rev: 2 }),
				action: async () => track(calls, "action", { jobId: JOB }),
				delete: async () => track(calls, "delete", { jobId: JOB }),
			},
			docker: {
				images: { pull: async () => track(calls, "pull", { jobId: JOB }) },
			},
			jobs: { get: async () => runningJob },
		});

	for (const [tool, input] of [
		["stack_deploy", { name: "web1" }],
		["stack_rollback", { name: "web1", rev: 1 }],
		["stack_power", { name: "web1", action: "restart" }],
		["stack_delete", { name: "web1" }],
		["image_pull", { ref: "busybox:1.36" }],
	] as const)
		test(`${tool} stops waiting when the run stops and says the job keeps running`, async () => {
			const calls: string[] = [];
			const parts: unknown[] = [];
			const abort = new AbortController();
			setTimeout(() => abort.abort(), 40);
			const started = Date.now();
			const def = defOf(tool);
			const { text, facts } = await def.execute(
				def.input.parse(input),
				toolCtx({
					caller: jobCaller(calls),
					signal: abort.signal,
					callId: "call-7",
					emit: (part) => parts.push(part),
				}),
			);
			expect(Date.now() - started).toBeLessThan(2000);
			expect(text).toContain("Stopped waiting");
			expect(text).toContain(JOB);
			expect(calls).toHaveLength(1);
			// a card of a job does not call it stopped: the job goes on and the page follows it
			const goesOn = {
				stack_deploy: "The deploy goes on.",
				stack_power: "The restart goes on.",
				image_pull: "The pull goes on.",
			}[tool as string];
			if (goesOn)
				expect(facts?.job).toMatchObject({
					state: "running",
					id: JOB,
					said: [`You stopped waiting. ${goesOn}`],
				});
			// the page is told which job the call waits for, and nothing about it
			expect(parts).toEqual([
				{
					type: "data-job",
					transient: true,
					data: { toolCallId: "call-7", jobId: JOB },
				},
			]);
		});

	test("a job that is still running when the wait is over is reported as running", async () => {
		const quick = createRegistry();
		registerToolModules(quick, {}, [
			createDockerTools({ pollMs: 5, deployWaitMs: 30 }),
		]);
		const def = quick.tool("stack_power");
		if (!def) throw new Error("missing");
		const text = (
			await def.execute(
				def.input.parse({ name: "web1", action: "stop" }),
				toolCtx({ caller: jobCaller([]) }),
			)
		).text;
		expect(text).toContain("still running");
	});
});

describe("errors", () => {
	test("a refusal of the panel is a short sentence; anything else goes up as it is", async () => {
		await expect(
			run("volume_delete", { name: "ghost1" }),
		).rejects.toBeInstanceOf(ToolFailure);
		const caller = fake({
			stacks: {
				list: async () => {
					throw new Error("database exploded with /var/lib/neo/neo.db");
				},
			},
		});
		const error = await run("stacks_list", {}, toolCtx({ caller })).catch(
			(e: unknown) => e,
		);
		expect(error).not.toBeInstanceOf(ToolFailure);
		expect((error as Error).message).toContain("database exploded");
	});

	test("without Docker the answer is the panel's sentence", async () => {
		const bare = {
			...context(),
			services: {},
		} as unknown as Context;
		const caller = appRouter.createCaller(bare) as Caller;
		await expect(run("images_list", {}, toolCtx({ caller }))).rejects.toThrow(
			"Docker is not enabled",
		);
	});
});

describe("the Docker tools with one box", () => {
	test("volume_delete does not read the list first", async () => {
		await h.host.docker.createVolume({
			name: "home_assistant_config",
			driver: "local",
			options: {},
			labels: { "com.docker.compose.project": "home_assistant" },
		});
		const list = vi.spyOn(docker.volumes, "list");
		expect(await run("volume_delete", { name: "home_assistant_config" })).toBe(
			"Deleted the volume home_assistant_config.",
		);
		expect(list).not.toHaveBeenCalled();
	});
});

describe("the Docker tools with a second box", () => {
	const BOX = "box-00000b02";
	let far: MockDocker;

	beforeEach(() => {
		far = createMockDocker({ seed: "box-2" });
		h.host.dockers.attach(BOX, far, {
			name: "box-2",
			onChange: () => () => {},
		});
		docker.stop();
		docker = new DockerServices({
			db: h.db,
			docker: h.host.docker,
			boxes: h.host.dockers,
			jobs: h.jobs,
			secrets: h.secrets,
			clock: () => h.now.value,
			proxySubnet: "172.30.0.0/16",
			redeploy: async () => {},
		});
	});

	/** The owner's caller, with the box list of a panel that has the second box. */
	const boxed = () => {
		const real = realCaller();
		return toolCtx({
			caller: new Proxy(real, {
				get: (target, key) =>
					key === "boxes"
						? { list: async () => [{ id: BOX, name: "box-2" }] }
						: Reflect.get(target, key),
			}),
		});
	};
	const call = (name: string, raw: unknown) => run(name, raw, boxed());
	const farContainer = async (name: string) =>
		(await far.containers({ all: true })).find((c) => c.name === name)
			?.id as string;

	test("the lists name the box of what is not on this server", async () => {
		for (const [tool, thing] of [
			["containers_list", "uptime-web-1"],
			["images_list", "louislam/uptime-kuma"],
			["volumes_list", "uptime_data"],
			["networks_list", "uptime_default"],
		] as const) {
			const out = await call(tool, {});
			const rows = out.split("\n");
			expect(rows.find((r) => r.includes(thing))).toContain("on box-2");
			expect(
				rows.filter((r) => !r.includes("on box-2")).length,
			).toBeGreaterThan(1);
		}
	});

	/** A caller whose one app, web1, runs on box-2; `calls` are what reached the router. */
	function farStack(
		over: Record<string, unknown> = {},
		boxList: () => Promise<unknown> = async () => [{ id: BOX, name: "box-2" }],
	) {
		const calls: [string, Record<string, unknown>][] = [];
		const detail = {
			name: "web1",
			box: BOX,
			notBackedUp: true,
			source: "inline",
			state: "running",
			containers: { up: 1, total: 1 },
			busy: null,
			approval: null,
			deployedRev: 1,
			composeDirty: false,
			envDirty: false,
			autoDeploy: { mode: "off" },
			restartPolicy: "unless-stopped",
			hooks: { pre: "", post: "" },
			lanAccess: false,
			deployKey: null,
			description: "",
			tags: [],
			services: [],
			containerList: [],
			pendingApproval: false,
			publicHostnames: [],
			internalUrl: null,
			lastDeploy: null,
			...over,
		};
		const record = (name: string, answer: unknown) => async (input: object) => {
			calls.push([name, input as Record<string, unknown>]);
			return answer;
		};
		const real = realCaller();
		const stacks = {
			list: async () => [detail],
			get: async () => detail,
			env: { list: async () => ({ vars: [], missing: [], dirty: false }) },
			create: record("create", { name: "web1" }),
			action: record("action", { jobId: "j1" }),
			deploy: record("deploy", { jobId: "j1", rev: 2 }),
			delete: record("delete", { jobId: "j1" }),
			rollback: record("rollback", { jobId: "j1", rev: 2 }),
			filesRestorePlan: record("plan", { versioned: false, total: 0 }),
		};
		const jobs = {
			get: async () => ({ state: "succeeded", message: "" }),
		};
		const ctx = toolCtx({
			caller: new Proxy(real, {
				get: (target, key) =>
					key === "boxes"
						? { list: boxList }
						: key === "stacks"
							? stacks
							: key === "jobs"
								? jobs
								: Reflect.get(target, key),
			}),
		});
		return { calls, run: (name: string, raw: unknown) => run(name, raw, ctx) };
	}

	test.each([
		["stack_power", { name: "web1", action: "stop" }],
		["stack_deploy", { name: "web1" }],
		["stack_delete", { name: "web1" }],
		["stack_update", { name: "web1", compose: SIMPLE_COMPOSE }],
		["stack_rollback", { name: "web1", rev: 1, restoreFiles: true }],
	])(
		"%s of an app on another box names that box, or does nothing",
		async (tool, input) => {
			const s = farStack();
			await expect(s.run(tool, input)).rejects.toThrow(
				/^Say which box: web1 is on box-2\.$/,
			);
			await expect(
				s.run(tool, { ...input, box: "this server" }),
			).rejects.toThrow(/web1 is not on this server: it is on box-2/);
			expect(s.calls).toEqual([]);
		},
	);

	test("an app of a box that was removed is named without the box's id", async () => {
		const s = farStack({ box: "box-00000c03" });
		const said = [
			await s.run("stacks_list", {}),
			await s.run("stack_get", { name: "web1", include: [] }),
			await s
				.run("stack_power", { name: "web1", action: "stop", box: "box-2" })
				.catch((error: Error) => error.message),
		].join("\n");
		expect(said).toContain("on a computer that was removed (not backed up)");
		expect(said).toContain("Runs on a computer that was removed.");
		expect(said).toContain("it is on a computer that was removed.");
		expect(said).not.toContain("box-00000c03");
	});

	test("a box list that cannot be read is not a removed computer", async () => {
		const s = farStack({}, async () => {
			throw new Error("Boxes are not available on this host");
		});
		const said = [
			await s.run("stacks_list", {}),
			await s.run("stack_get", { name: "web1", include: [] }),
			await s
				.run("stack_power", { name: "web1", action: "stop" })
				.catch((error: Error) => error.message),
		].join("\n");
		expect(said).toContain("on another computer (not backed up)");
		expect(said).toContain("Runs on another computer.");
		expect(said).toContain("web1 is on another computer.");
		expect(said).not.toContain("removed");
		expect(said).not.toContain(BOX);
	});

	test("with the box named, the call runs and the owner is asked", async () => {
		const s = farStack();
		const stop = { name: "web1", action: "stop", box: "box-2" };
		expect(riskOf("stack_power", stop)).toBe("control");
		expect(riskOf("stack_deploy", { name: "web1", box: "box-2" })).toBe(
			"control",
		);
		expect(await s.run("stack_power", stop)).toBe("stop of web1 succeeded.");
		expect(s.calls.map((c) => c[0])).toEqual(["action"]);
	});

	test("stack_create takes a box by name", async () => {
		const s = farStack();
		const create = { name: "web1", source: inline(), box: "box-2" };
		expect(riskOf("stack_create", create)).toBe("control");
		expect(await s.run("stack_create", create)).toContain(
			"Created the stack web1 (inline) on box-2.",
		);
		expect(s.calls[0]?.[1]).toMatchObject({ box: BOX });
	});

	test("the list and the detail say the box and that nothing there is backed up", async () => {
		const s = farStack();
		expect(await s.run("stacks_list", {})).toContain(
			"never, on box-2 (not backed up)",
		);
		expect(await s.run("stack_get", { name: "web1", include: [] })).toContain(
			"Runs on box-2. Not backed up: no backup holds the data in its volumes.",
		);
	});

	test("a rollback there is asked for with its files, since which ones change is not shown", async () => {
		const s = farStack();
		const rollback = { name: "web1", rev: 1, box: "box-2" };
		expect(await s.run("stack_rollback", rollback)).toMatch(
			/Not rolled back.*restoreFiles: true/s,
		);
		expect(s.calls).toEqual([]);
		const asked = { ...rollback, restoreFiles: true };
		expect(riskOf("stack_rollback", asked)).toBe("always");
		expect(await s.run("stack_rollback", asked)).toContain("succeeded");
		expect(s.calls.map((c) => c[0])).toEqual(["rollback"]);
	});

	test("container_logs reads where the container is and names the box", async () => {
		const out = await call("container_logs", { container: "uptime-web-1" });
		expect(out).toMatch(/^Container on box-2\.\n/);
		expect(out).toMatch(/lines:\n/);
	});

	test("container_power on the box needs the box named, and is asked like a control call", async () => {
		const id = await farContainer("uptime-web-1");
		const stop = { container: "uptime-web-1", action: "stop" };
		await expect(call("container_power", stop)).rejects.toThrow(
			/Say which box: uptime-web-1 is on box-2/,
		);
		expect((await far.container(id))?.state).toBe("running");
		expect(riskOf("container_power", { ...stop, box: "box-2" })).toBe(
			"control",
		);
		expect(riskOf("container_power", { ...stop, box: "this server" })).toBe(
			"safe",
		);
		expect(riskOf("container_power", stop)).toBe("safe");
		expect(await call("container_power", { ...stop, box: "box-2" })).toContain(
			"on box-2",
		);
		expect((await far.container(id))?.state).not.toBe("running");
	});

	test("volume_prune does not take a name of the other box for one of this server", async () => {
		await far.createVolume({
			name: "spare",
			driver: "local",
			options: {},
			labels: {},
		});
		await expect(call("volume_prune", { names: ["spare"] })).rejects.toThrow(
			/Say which box: spare is on box-2/,
		);
		expect((await far.volumes()).map((v) => v.name)).toContain("spare");
	});

	test("a pull for the box is asked, and it and a prune say the box", async () => {
		const pull = { ref: "nginx:1.27" };
		expect(riskOf("image_pull", pull)).toBe("safe");
		expect(riskOf("image_pull", { ...pull, box: "box-2" })).toBe("control");
		expect(await call("image_pull", { ...pull, box: "box-2" })).toContain(
			"Pull of nginx:1.27 on box-2",
		);
		expect(await call("image_prune", { box: "box-2" })).toContain("on box-2");
	});

	test("container_logs waits for a box that answers after more than a second", async () => {
		const slow = createMockDocker({ seed: "box-2" });
		const real = slow.container.bind(slow);
		slow.container = async (id) => {
			await new Promise((resolve) => setTimeout(resolve, 1_500));
			return real(id);
		};
		const b = await startTestBox({ docker: slow });
		h.host.dockers.attach(BOX, b.remoteDocker, {
			name: "box-2",
			onChange: () => () => {},
		});
		try {
			expect(
				await call("container_logs", { container: "uptime-web-1" }),
			).toMatch(/lines:\n/);
		} finally {
			await b.stop();
		}
	}, 20_000);

	test("container_logs says that the box did not answer, not that there are no lines", async () => {
		far.logs = () => {
			const done = Promise.reject(
				new NeoError("UNAVAILABLE", "box-2 did not answer in time"),
			);
			done.catch(() => {});
			return { stop() {}, done, started: done };
		};
		await expect(
			call("container_logs", { container: "uptime-web-1" }),
		).rejects.toThrow(
			/box-2 did not answer in time.*does not mean that it is empty/,
		);
	});

	test("a list says how many rows of the box it cannot show", async () => {
		const list = await far.containers({ all: true });
		const odd = (id: string) => ({
			...(list[0] as (typeof list)[number]),
			id: id.repeat(64),
			restartCount: 1.5,
		});
		far.containers = async () => [...list, odd("e"), odd("f")];
		const b = await startTestBox({ docker: far });
		h.host.dockers.attach(BOX, b.remoteDocker, {
			name: "box-2",
			onChange: () => () => {},
		});
		try {
			expect(await call("containers_list", {})).toContain(
				"2 containers of box-2 could not be read and are not shown.",
			);
			expect(await call("images_list", {})).not.toContain("could not be read");
		} finally {
			await b.stop();
		}
	}, 20_000);

	test("container_logs says above the lines that a log broke off", async () => {
		far.logs = (ids, _opts, onLine) => {
			const done = (async () => {
				for (const at of [1, 2, 3])
					onLine({
						container: ids[0] as string,
						stream: "stdout",
						at,
						text: `line ${at}`,
					});
				throw new NeoError("UNAVAILABLE", "The connection to box-2 was lost.");
			})();
			done.catch(() => {});
			return { stop() {}, done, started: Promise.resolve() };
		};
		const text = await call("container_logs", { container: "uptime-web-1" });
		expect(text).toMatch(
			/The connection to box-2 was lost\. The log may not be complete\.[\s\S]*line 1[\s\S]*line 3/,
		);
	});

	test("a name on this server and on the box asks which box; naming one settles it", async () => {
		const near = (await h.host.docker.containers({ all: true }))[0];
		const list = await far.containers({ all: true });
		far.containers = async () =>
			list.map((c, i) => (i === 0 ? { ...c, name: near?.name as string } : c));
		await expect(
			call("container_power", { container: near?.name, action: "restart" }),
		).rejects.toThrow(/Say which box: .*this server.*box-2/);
		expect(
			await call("container_power", {
				container: near?.name,
				action: "restart",
				box: "this server",
			}),
		).not.toContain("on box-2");
		await expect(
			call("container_power", {
				container: near?.name,
				action: "restart",
				box: "box-9",
			}),
		).rejects.toThrow(/no box named box-9/);
	});

	test("a project name no stack can have on either box breaks no list", async () => {
		for (const d of [h.host.docker, far])
			await d.createVolume({
				name: `ha_${d === far ? "far" : "near"}`,
				driver: "local",
				options: {},
				labels: { "com.docker.compose.project": "home_assistant" },
			});
		expect(await call("volumes_list", {})).toContain("home_assistant");
		await call("networks_list", {});
		await call("volume_delete", { name: "ha_near", box: "this server" });
		await call("volume_delete", { name: "ha_far", box: "box-2" });
	});

	test("pull, prune and delete take the box; without one a thing only the box has is not touched", async () => {
		const pulled = vi.spyOn(far, "pullImage");
		await call("image_pull", { ref: "nginx:1.27", box: "box-2" });
		expect(pulled).toHaveBeenCalledOnce();

		await expect(
			call("volume_delete", { name: "uptime_data" }),
		).rejects.toThrow(/Say which box/);
		await far.createVolume({
			name: "spare",
			driver: "local",
			options: {},
			labels: {},
		});
		await call("volume_prune", {});
		expect((await far.volumes()).map((v) => v.name)).toContain("spare");
		expect(await call("volume_prune", { box: "box-2" })).toContain("spare");
		expect((await far.volumes()).map((v) => v.name)).toEqual(["uptime_data"]);

		const here = vi.spyOn(h.host.docker, "pruneImages");
		const there = vi.spyOn(far, "pruneImages");
		await call("image_prune", { all: true, box: "box-2" });
		expect(there).toHaveBeenCalledOnce();
		expect(here).not.toHaveBeenCalled();
	});
});

// Pinned byte for byte, as beta.10 wrote them.
describe("the sentences of stack_update", () => {
	test("are these, to the byte", async () => {
		await run("stack_create", { name: "web1", source: inline() });
		expect([
			await run("stack_update", {
				name: "web1",
				compose: `${SIMPLE_COMPOSE}    restart: always\n`,
			}),
			await run("stack_update", {
				name: "web1",
				env: [{ key: "DB_PASSWORD", value: "abcdefgh1234", secret: true }],
			}),
			await run("stack_update", {
				name: "web1",
				compose: `${SIMPLE_COMPOSE}    environment:\n      DB_PASSWORD: \${DB_PASSWORD}\n`,
				env: [{ key: "MODE", value: "x" }],
			}),
		]).toEqual([
			"Updated web1: compose: saved as the draft.\nThe changes are a draft; stack_deploy runs them. Link: /docker/web1",
			"Updated web1: variable DB_PASSWORD set (secret).\nThe changes are a draft; stack_deploy runs them. Link: /docker/web1",
			"Updated web1: compose: saved as the draft; variable MODE set (plain).\nThe changes are a draft; stack_deploy runs them. Link: /docker/web1",
		]);
	});
});

describe("the tables of the Docker lists", () => {
	test("hold a row for every line of the list", async () => {
		await run("stack_create", { name: "web1", source: inline() });
		await settled("web1");
		for (const name of [
			"stacks_list",
			"containers_list",
			"images_list",
			"volumes_list",
			"networks_list",
		]) {
			const def = defOf(name);
			const result = await def.execute(def.input.parse({}), toolCtx());
			const view = buildView(
				"list",
				name,
				result.text,
				result.facts,
			) as Extract<ToolResultView, { kind: "list" }>;
			expect(view.rows.length, name).toBeGreaterThan(0);
			expect(view.rows, name).toHaveLength(result.text.split("\n").length);
			expect(view.notes, name).toBeUndefined();
		}
	});
});
