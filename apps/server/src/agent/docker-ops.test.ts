import { PassThrough } from "node:stream";
import {
	createMockDocker,
	type DockerDriver,
	LineReader,
	type MockDocker,
} from "@neo/host";
import {
	AGENT_MAX_LINE_BYTES,
	type AgentHello,
	DOCKER_EVENT_TOPIC,
	NeoError,
} from "@neo/shared";
import { describe, expect, test } from "vitest";
import { createAgentOps } from "./ops.js";
import { runAgentSession } from "./session.js";
import {
	APP_BUSY_TEXT,
	IMAGES_BUSY_TEXT,
	type StackLocks,
} from "./stack-locks.js";

// The `docker.*` operations as box 1 could send them if it did not check its own arguments: every refusal is the agent's own.
// Box 2 does not take box 1's word for anything it is asked.

const hello: AgentHello = {
	v: 1,
	release: "1.0.0-test",
	machineId: "0123456789abcdef0123456789abcdef",
	role: "worker",
};

const info = async () => ({
	hostName: "box-2",
	os: "Debian",
	kernel: "6",
	uptimeSeconds: 1,
	threads: 1,
	memoryBytes: 1,
	diskFreeBytes: 1,
	mac: null,
	address: null,
	docker: null,
});

interface Options {
	docker?: DockerDriver;
	stackLocks?: StackLocks;
	sweepLogins?: () => Promise<void>;
}

function start(o: Options) {
	const input = new PassThrough();
	const output = new PassThrough();
	const reader = new LineReader(output, AGENT_MAX_LINE_BYTES);
	const logged: string[] = [];
	const done = runAgentSession({
		input,
		output,
		hello,
		ops: createAgentOps({
			info,
			now: () => 1,
			docker: o.docker,
			stackLocks: o.stackLocks,
			sweepLogins: o.sweepLogins,
		}),
		openTimeoutMs: 2000,
		log: (line) => logged.push(line),
	});
	void done.then(() => output.end());
	const send = (value: unknown) => input.write(`${JSON.stringify(value)}\n`);
	const next = async (): Promise<Record<string, unknown>> => {
		const line = await reader.readLine();
		if (line === null) throw new Error("the session ended");
		return JSON.parse(line) as Record<string, unknown>;
	};
	return { input, output, reader, send, next, done, logged };
}

/** One request on a control session: the answer's `ok`, and its `error` or `result`. */
async function ask(
	o: Options,
	op: string,
	args: unknown,
): Promise<Record<string, unknown>> {
	const s = start(o);
	await s.next();
	s.send({ kind: "control" });
	s.send({ id: 1, op, args });
	let line = await s.next();
	while ("event" in line) line = await s.next();
	s.input.end();
	return line;
}

/** One `call` or `stream` session: the first line after the hello. */
async function open(
	o: Options,
	kind: "call" | "stream",
	op: string,
	args: unknown,
) {
	const s = start(o);
	await s.next();
	s.send({ kind, op, args });
	const first = await s.next();
	return { ...s, first };
}

const errorOf = (reply: Record<string, unknown>) =>
	reply.error as { code: string; message: string };

const running = async (docker: DockerDriver) => {
	const found = (await docker.containers()).find((c) => c.state === "running");
	if (!found) throw new Error("the mock has no running container");
	return found;
};

const UNKNOWN = "0".repeat(64);
const PASSWORD = "hunter2-very-secret";

describe("what the agent refuses", () => {
	const docker = createMockDocker();

	test.each([
		["a short container id", "docker.container", { id: "0123456789ab" }],
		["a name as a container id", "docker.container", { id: "jellyfin" }],
		["an option as a container id", "docker.container", { id: "-f" }],
		[
			"an unknown action",
			"docker.container.action",
			{ id: UNKNOWN, action: "pause" },
		],
		["a path as a volume", "docker.volume.remove", { name: "../etc" }],
		["an option as a volume", "docker.volume.remove", { name: "-f" }],
		["an image id that is a name", "docker.image.remove", { id: "nginx" }],
		["a bad project", "docker.containers", { project: "--all" }],
		[
			"more ids than stats take",
			"docker.stats",
			{ ids: Array.from({ length: 501 }, () => UNKNOWN) },
		],
		[
			"too many arguments of a command",
			"docker.exec",
			{
				id: UNKNOWN,
				argv: Array.from({ length: 65 }, () => "x"),
				timeoutMs: 1000,
				maxBytes: 100,
			},
		],
		[
			"an argument over 4 KiB",
			"docker.exec",
			{
				id: UNKNOWN,
				argv: ["é".repeat(2049)],
				timeoutMs: 1000,
				maxBytes: 100,
			},
		],
		[
			"a NUL in an argument",
			"docker.exec",
			{ id: UNKNOWN, argv: ["a\0b"], timeoutMs: 1000, maxBytes: 100 },
		],
		[
			"a command that may run longer than two minutes",
			"docker.exec",
			{ id: UNKNOWN, argv: ["true"], timeoutMs: 120_001, maxBytes: 100 },
		],
		[
			"more output than a MiB",
			"docker.exec",
			{ id: UNKNOWN, argv: ["true"], timeoutMs: 1000, maxBytes: 1024 * 1025 },
		],
		[
			"a working directory that is not absolute",
			"docker.exec",
			{
				id: UNKNOWN,
				argv: ["true"],
				workdir: "tmp",
				timeoutMs: 1000,
				maxBytes: 1,
			},
		],
		[
			"an image to keep (box 1's ids mean nothing here)",
			"docker.image.prune",
			{ all: true, keep: [] },
		],
	])("%s", async (_what, op, args) => {
		const reply = await ask({ docker }, op, args);
		expect(reply.ok).toBe(false);
		expect(errorOf(reply).code).toBe("INVALID");
	});

	test("a prune with a list removes what is in it and nothing else", async () => {
		const docker = createMockDocker();
		const before = (await docker.images()).map((i) => i.id);
		const reply = await ask({ docker }, "docker.image.prune", {
			all: true,
			only: [],
		});
		expect(reply).toMatchObject({ ok: true, result: { removed: [] } });
		expect((await docker.images()).map((i) => i.id)).toEqual(before);
	});

	// the list cuts an image's tags: what nobody saw whole is not removed with it
	test("a prune with a list leaves an image whose tags the list did not show whole", async () => {
		const docker = createMockDocker();
		const real = docker.images.bind(docker);
		const [first, second] = (await real()).map((i) => i.id);
		const tags = Array.from({ length: 51 }, (_, n) => `app:${n}`);
		docker.images = async () =>
			(await real()).map((i) =>
				i.id === first ? { ...i, repoTags: tags } : i,
			);
		let asked: readonly string[] | undefined;
		docker.pruneImages = async (o) => {
			asked = o.only;
			return { removed: [], reclaimedBytes: 0 };
		};
		await ask({ docker }, "docker.image.prune", {
			all: true,
			only: [first as string, second as string],
		});
		expect(asked).toEqual([second]);
	});

	test.each([
		["docker.container.action", { id: UNKNOWN, action: "stop" }],
		[
			"docker.exec",
			{ id: UNKNOWN, argv: ["true"], timeoutMs: 1000, maxBytes: 100 },
		],
		["docker.volume.remove", { name: "no-such-volume" }],
	])("%s of something that is not there is NOT_FOUND", async (op, args) => {
		const reply = await ask({ docker }, op, args);
		expect(errorOf(reply).code).toBe("NOT_FOUND");
	});

	test("an unknown container is null", async () => {
		const reply = await ask({ docker }, "docker.container", { id: UNKNOWN });
		expect(reply).toMatchObject({ ok: true, result: null });
	});

	test.each([
		["docker.logs", { ids: [UNKNOWN], tail: 10, follow: false }, "NOT_FOUND"],
		["docker.logs", { ids: [], tail: 10, follow: false }, "INVALID"],
		[
			"docker.logs",
			{
				ids: Array.from({ length: 51 }, () => UNKNOWN),
				tail: 1,
				follow: false,
			},
			"INVALID",
		],
		["docker.logs", { ids: [UNKNOWN], tail: 10_001, follow: false }, "INVALID"],
		["docker.shell", { id: UNKNOWN, cols: 80, rows: 24 }, "NOT_FOUND"],
		["docker.shell", { id: UNKNOWN, cols: 1001, rows: 24 }, "INVALID"],
		["docker.shell", { id: UNKNOWN, cols: 80, rows: 0 }, "INVALID"],
	])("the stream %s %j is %s", async (op, args, code) => {
		const s = await open({ docker }, "stream", op, args);
		expect(s.first.ok).toBe(false);
		expect(errorOf(s.first).code).toBe(code);
		s.input.end();
	});

	test("a shell in a stopped container is CONFLICT", async () => {
		const own = createMockDocker();
		const c = await running(own);
		await own.containerAction(c.id, "stop");
		const s = await open({ docker: own }, "stream", "docker.shell", {
			id: c.id,
			cols: 80,
			rows: 24,
		});
		expect(errorOf(s.first).code).toBe("CONFLICT");
		s.input.end();
	});

	test("without Docker every operation says so", async () => {
		for (const [op, args] of [
			["docker.info", {}],
			["docker.containers", {}],
			["docker.volume.remove", { name: "x" }],
		] as const) {
			const reply = await ask({}, op, args);
			expect(errorOf(reply).code).toBe("UNAVAILABLE");
		}
	});
});

describe("Docker that comes while a session is open", () => {
	test("is used by the next call, without a new session", async () => {
		let here = false;
		const ops = createAgentOps({
			info,
			now: () => 1,
			docker: createMockDocker(),
			dockerHere: () => here,
		});
		const version = () =>
			ops.handlers["docker.info"](
				{},
				{
					signal: new AbortController().signal,
					progress: () => {},
					event: () => {},
				},
			);
		await expect(version()).rejects.toMatchObject({ code: "UNAVAILABLE" });
		here = true;
		await expect(version()).resolves.toMatchObject({ available: true });
	});
});

describe("while an app deploy runs on this box", () => {
	/** An apply of jellyfin holds its lock and, as every apply, shares the image lock. */
	const busy: StackLocks = {
		app: (name, work) => {
			if (name !== "jellyfin") return work();
			return Promise.reject(new NeoError("CONFLICT", APP_BUSY_TEXT));
		},
		start: (_name, work) => work(),
		images: () => Promise.reject(new NeoError("CONFLICT", IMAGES_BUSY_TEXT)),
	};
	const ofJellyfin = async (docker: MockDocker) => {
		const found = (await docker.containers({ project: "jellyfin" }))[0];
		if (!found) throw new Error("no jellyfin in the mock");
		return found;
	};

	test.each(["kill", "remove", "stop", "restart", "start"])(
		"%s of a container of that app is refused",
		async (action) => {
			const docker = createMockDocker();
			const c = await ofJellyfin(docker);
			const reply = await ask(
				{ docker, stackLocks: busy },
				"docker.container.action",
				{ id: c.id, action },
			);
			expect(errorOf(reply)).toMatchObject({
				code: "CONFLICT",
				message: APP_BUSY_TEXT,
			});
			expect(await docker.container(c.id)).toMatchObject({ state: "running" });
		},
	);

	test("another app's container can be removed", async () => {
		const docker = createMockDocker();
		const other = (await docker.containers({ project: "nextcloud" }))[0];
		const removed = await ask(
			{ docker, stackLocks: busy },
			"docker.container.action",
			{ id: other?.id, action: "remove" },
		);
		expect(removed.ok).toBe(true);
	});

	test.each([
		["docker.image.prune", { all: true }],
		["docker.image.remove", { id: `sha256:${"a".repeat(64)}` }],
	])("%s is refused: it could take what the apply pulled", async (op, args) => {
		const docker = createMockDocker();
		const before = (await docker.images()).length;
		const reply = await ask({ docker, stackLocks: busy }, op, args);
		expect(errorOf(reply)).toMatchObject({
			code: "CONFLICT",
			message: IMAGES_BUSY_TEXT,
		});
		expect(await docker.images()).toHaveLength(before);
	});

	test("the volume of that app stays", async () => {
		const docker = createMockDocker();
		for (const c of await docker.containers({
			project: "jellyfin",
			all: true,
		}))
			await docker.containerAction(c.id, "remove");
		const reply = await ask(
			{ docker, stackLocks: busy },
			"docker.volume.remove",
			{ name: "jellyfin_config" },
		);
		expect(errorOf(reply).code).toBe("CONFLICT");
		expect((await docker.volumes()).map((v) => v.name)).toContain(
			"jellyfin_config",
		);
	});
});

describe("volumes", () => {
	test("a volume whose app still has a container is refused", async () => {
		const docker = createMockDocker();
		const reply = await ask({ docker }, "docker.volume.remove", {
			name: "jellyfin_config",
		});
		expect(errorOf(reply).code).toBe("CONFLICT");
	});

	test("a volume nothing uses goes", async () => {
		const docker = createMockDocker();
		await docker.createVolume({
			name: "loose",
			driver: "local",
			options: {},
			labels: {},
		});
		const reply = await ask({ docker }, "docker.volume.remove", {
			name: "loose",
		});
		expect(reply.ok).toBe(true);
		expect((await docker.volumes()).map((v) => v.name)).not.toContain("loose");
	});
});

describe("what leaves the box", () => {
	test("a list too large for a line is cut to fit, not refused", async () => {
		const docker = createMockDocker();
		const real = await docker.containers({ all: true });
		const huge: DockerDriver = {
			...docker,
			containers: async () =>
				Array.from({ length: 2500 }, (_, i) => ({
					...(real[0] as (typeof real)[number]),
					id: i.toString(16).padStart(64, "0"),
					name: `c${i}`,
					labels: {
						"com.docker.compose.project": "big",
						...Object.fromEntries(
							Array.from({ length: 200 }, (_, k) => [
								`l${k}`,
								"v".repeat(5000),
							]),
						),
					},
				})),
		};
		const reply = await ask({ docker: huge }, "docker.containers", {
			all: true,
		});
		expect(reply.ok).toBe(true);
		const list = reply.result as { labels: Record<string, string> }[];
		expect(list.length).toBeGreaterThan(0);
		expect(list.length).toBeLessThanOrEqual(2000);
		// what says whose container it is stays
		expect(list[0]?.labels["com.docker.compose.project"]).toBe("big");
		expect(Buffer.byteLength(JSON.stringify(reply))).toBeLessThan(
			AGENT_MAX_LINE_BYTES,
		);
	});

	test("the output of a command is cut to what a line holds", async () => {
		const docker = createMockDocker();
		const c = await running(docker);
		const loud: DockerDriver = {
			...docker,
			exec: async () => ({
				code: 0,
				stdout: "\u0001".repeat(1024 * 1024),
				stderr: "\u0002".repeat(1024 * 1024),
				truncated: { stdout: false, stderr: false },
				timedOut: false,
			}),
		};
		const reply = await ask({ docker: loud }, "docker.exec", {
			id: c.id,
			argv: ["true"],
			timeoutMs: 1000,
			maxBytes: 1024 * 1024,
		});
		expect(reply.ok).toBe(true);
		expect(reply.result).toMatchObject({
			truncated: { stdout: true, stderr: true },
		});
	});

	test("an event of Docker reaches the control session", async () => {
		const docker = createMockDocker();
		const c = await running(docker);
		const s = start({ docker });
		await s.next();
		s.send({ kind: "control" });
		s.send({
			id: 1,
			op: "docker.container.action",
			args: { id: c.id, action: "stop" },
		});
		let line = await s.next();
		while (!("event" in line)) line = await s.next();
		expect(line.event).toMatchObject({
			topic: DOCKER_EVENT_TOPIC,
			data: { type: "container", action: "die", id: c.id },
		});
		s.input.end();
	});
});

describe("pulling an image with a login", () => {
	const auth = {
		host: "registry.example.com",
		username: "user",
		password: PASSWORD,
	};

	test("hands the login to Docker for this call and never says it", async () => {
		const docker = createMockDocker();
		const seen: unknown[] = [];
		const chatty: DockerDriver = {
			...docker,
			pullImage: async (_ref, opts) => {
				seen.push(opts.auth);
				opts.onLine?.(`login user ${PASSWORD}`);
				opts.onLine?.(
					`Basic ${Buffer.from(`user:${PASSWORD}`).toString("base64")}`,
				);
				return { digest: null };
			},
		};
		const s = await open({ docker: chatty }, "call", "docker.image.pull", {
			ref: "registry.example.com/app:1",
			auth,
		});
		const lines = [s.first];
		while (!("ok" in (lines.at(-1) as object))) lines.push(await s.next());
		expect(seen).toEqual([auth]);
		expect(lines.at(-1)).toMatchObject({ ok: true });
		const text = JSON.stringify(lines) + JSON.stringify(s.logged);
		expect(text).not.toContain(PASSWORD);
		expect(text).not.toContain(
			Buffer.from(`user:${PASSWORD}`).toString("base64"),
		);
	});

	test("logins an earlier pull left behind are removed before this one", async () => {
		const docker = createMockDocker();
		const order: string[] = [];
		const s = await open(
			{
				docker: {
					...docker,
					pullImage: async () => {
						order.push("pull");
						return { digest: null };
					},
				},
				sweepLogins: async () => {
					order.push("sweep");
				},
			},
			"call",
			"docker.image.pull",
			{ ref: "registry.example.com/app:1", auth },
		);
		const lines = [s.first];
		while (!("ok" in (lines.at(-1) as object))) lines.push(await s.next());
		expect(order).toEqual(["sweep", "pull"]);
	});

	test("an error of the pull does not say it either", async () => {
		const docker = createMockDocker();
		const failing: DockerDriver = {
			...docker,
			pullImage: async () => {
				throw new (await import("@neo/shared")).NeoError(
					"UNAVAILABLE",
					`unauthorized: ${PASSWORD}`,
				);
			},
		};
		const s = await open({ docker: failing }, "call", "docker.image.pull", {
			ref: "registry.example.com/app:1",
			auth,
		});
		expect(s.first.ok).toBe(false);
		expect(JSON.stringify([s.first, s.logged])).not.toContain(PASSWORD);
	});

	test("the session waits for the pull to clean up when box 1 goes away", async () => {
		const docker = createMockDocker();
		let cleaned = false;
		const slow: DockerDriver = {
			...docker,
			pullImage: async (_ref, opts) => {
				try {
					await new Promise<void>((resolve) =>
						opts.signal?.addEventListener("abort", () => resolve()),
					);
					// what `withAuthConfig` does in its finally: removing the folder with the login takes a moment
					await new Promise((resolve) => setTimeout(resolve, 50));
					return { digest: null };
				} finally {
					cleaned = true;
				}
			},
		};
		const s = start({ docker: slow });
		await s.next();
		s.send({
			kind: "call",
			op: "docker.image.pull",
			args: { ref: "registry.example.com/app:1", auth },
		});
		setTimeout(() => s.input.end(), 30);
		await s.done;
		expect(cleaned).toBe(true);
	});

	test.each([
		["a local image", { ref: "local/app:latest" }],
		["a reference that is an option", { ref: "-x" }],
		[
			"a registry host with a path",
			{ ref: "nginx:1", auth: { ...auth, host: "a.example.com/x" } },
		],
		[
			"a line break in the password",
			{ ref: "nginx:1", auth: { ...auth, password: "a\nb" } },
		],
	])("%s is refused", async (_what, args) => {
		const s = await open(
			{ docker: createMockDocker() },
			"call",
			"docker.image.pull",
			args,
		);
		expect(s.first.ok).toBe(false);
		expect(errorOf(s.first).code).toBe("INVALID");
	});
});
