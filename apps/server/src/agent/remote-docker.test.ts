import {
	createMockDocker,
	type DockerDriver,
	type MockDocker,
} from "@neo/host";
import { AGENT_OPS, NeoError } from "@neo/shared";
import { afterEach, describe, expect, test, vi } from "vitest";
import { z } from "zod";
import { startTestBox, type TestBox } from "./test-rig.js";

// Box 1's side of the Docker operations: it trusts nothing a box answers, it says what a box cannot do, and it cleans the lines
// of a box before anyone reads them.

const boxes: TestBox[] = [];
afterEach(async () => {
	for (const box of boxes.splice(0)) await box.stop();
});

async function box(
	o: Parameters<typeof startTestBox>[0] = {},
): Promise<TestBox> {
	const started = await startTestBox(o);
	boxes.push(started);
	return started;
}

/** A box whose answers for `ops` are whatever `handlers` say: a box that was taken over. */
async function liar(
	handlers: Record<string, (args: unknown) => Promise<unknown>>,
) {
	const docker = createMockDocker();
	return await box({
		docker,
		agentOps: (real) => ({
			defs: {
				...real.defs,
				...Object.fromEntries(
					Object.keys(handlers).map((op) => [
						op,
						{ ...AGENT_OPS[op as "docker.info"], result: z.unknown() },
					]),
				),
			} as typeof real.defs,
			handlers: { ...real.handlers, ...handlers } as typeof real.handlers,
			events: real.events,
		}),
	});
}

const failure = async (work: Promise<unknown>): Promise<NeoError> => {
	try {
		await work;
	} catch (error) {
		if (error instanceof NeoError) return error;
		throw error;
	}
	throw new Error("expected a refusal");
};

const container = (over: object = {}) => ({
	id: "a".repeat(64),
	name: "web",
	project: null,
	service: null,
	image: "nginx",
	imageId: "sha256:abc",
	state: "running",
	health: null,
	exitCode: null,
	startedAt: null,
	restartCount: 0,
	ports: [],
	networks: [],
	labels: {},
	...over,
});

describe("answers of a box", () => {
	test.each([
		["a list of 2001 entries", Array.from({ length: 2001 }, () => container())],
		["not a list", { containers: [] }],
	])("%s is refused", async (_what, answer) => {
		const b = await liar({ "docker.containers": async () => answer });
		const error = await failure(b.remoteDocker.containers({ all: true }));
		expect(error.code).toBe("INTERNAL");
		expect(error.message).not.toContain("jellyfin");
	});

	test.each([
		["an id that is not one", { id: "jellyfin" }],
		["a name of 300 characters", { name: "a".repeat(300) }],
		["a state nobody knows", { state: "levitating" }],
	])("a row with %s is left out, the others stay", async (_what, over) => {
		const b = await liar({
			"docker.containers": async () => [
				container(),
				container({ id: "c".repeat(64), ...over }),
			],
		});
		const list = await b.remoteDocker.containers({ all: true });
		expect(list.map((c) => c.id)).toEqual(["a".repeat(64)]);
	});

	test("a row is shown as far as it is valid, and what only this server says is not taken from it", async () => {
		const b = await liar({
			"docker.containers": async () => [
				container({ box: "local", stack: "x", exitCode: 1.5 }),
			],
		});
		const [row] = await b.remoteDocker.containers({ all: true });
		expect(row).toMatchObject({ name: "web", exitCode: null, stack: null });
		expect(row).not.toHaveProperty("box");
	});

	test("numbers that are not whole never reach the panel", async () => {
		const stats = {
			id: "a".repeat(64),
			cpuPercent: 1.5,
			memoryBytes: 1.5,
			memoryLimitBytes: 2,
			at: 1,
		};
		const b = await liar({
			"docker.stats": async () => [stats, { ...stats, memoryBytes: 2 }],
			"docker.volume.sizes": async () => ({ a: 2.5, b: 3 }),
		});
		expect(await b.remoteDocker.stats()).toEqual([
			{ ...stats, memoryBytes: 2 },
		]);
		expect(await b.remoteDocker.volumeSizes()).toEqual({ b: 3 });
	});

	test("an odd row of the box's own Docker does not break the box's list either", async () => {
		const docker = createMockDocker();
		const [first] = await docker.containers({ all: true });
		docker.containers = async () => [
			first as never,
			{ ...first, id: "d".repeat(64), restartCount: 1.5 } as never,
		];
		const b = await box({ docker });
		expect(
			(await b.remoteDocker.containers({ all: true })).map((c) => c.id),
		).toEqual([first?.id]);
	});

	test("names lose what could fake a line or turn text around, and a time nobody can show is left out", async () => {
		const b = await liar({
			"docker.containers": async () => [
				container({
					name: "web\n| db | running",
					project: "blog\u202e",
					service: "s\u0007",
					image: "nginx\nx",
					labels: { "com.example\u0007": "a\nb" },
					startedAt: 9e15,
				}),
			],
		});
		const [row] = await b.remoteDocker.containers({ all: true });
		expect(row).toMatchObject({
			name: "web\ufffd| db | running",
			project: "blog\ufffd",
			service: "s\ufffd",
			image: "nginx\ufffdx",
			labels: { "com.example\ufffd": "a\ufffdb" },
			startedAt: null,
		});
	});

	test("how many rows of a list are missing is told: unreadable here, and cut there", async () => {
		const b = await liar({
			"docker.containers": async () => [
				container(),
				container({ id: "nonsense" }),
				{ leftOut: 3 },
			],
			"docker.images": async () => [],
		});
		expect(await b.remoteDocker.containers({ all: true })).toHaveLength(1);
		await b.remoteDocker.images();
		expect(b.remoteDocker.leftOut?.()).toEqual({ containers: 4 });
	});

	test("a list too long for one answer says how many rows the box left out", async () => {
		const docker = createMockDocker();
		const [first] = await docker.containers({ all: true });
		docker.containers = async () =>
			Array.from({ length: 2005 }, (_, i) => ({
				...(first as NonNullable<typeof first>),
				id: i.toString(16).padStart(64, "0"),
				name: `c${i}`,
				labels: {},
				mounts: [],
			}));
		const b = await box({ docker });
		const list = await b.remoteDocker.containers({ all: true });
		const told = b.remoteDocker.leftOut?.().containers ?? 0;
		expect(list.length + told).toBe(2005);
		expect(told).toBeGreaterThanOrEqual(6);
	});

	test("an answer about another container than the one asked for is refused", async () => {
		const b = await liar({
			"docker.container": async () => container({ id: "b".repeat(64) }),
		});
		const error = await failure(b.remoteDocker.container("a".repeat(64)));
		expect(error.code).toBe("INTERNAL");
	});

	test("a good list comes back without a stack of its own", async () => {
		const b = await box({ docker: createMockDocker() });
		const list = await b.remoteDocker.containers({ all: true });
		expect(list.length).toBeGreaterThan(0);
		for (const c of list) expect(c.stack).toBeNull();
	});

	test("an event that is not one is dropped, a flood of events becomes a resync", async () => {
		const docker = createMockDocker();
		let push: (topic: string, data: unknown) => void = () => {};
		const b = await box({
			docker,
			agentOps: (real) => ({
				...real,
				events: {
					subscribe: (p) => {
						push = p;
						return () => {};
					},
				},
			}),
		});
		const seen: unknown[] = [];
		const off = b.remoteDocker.watch((e) => seen.push(e));
		await b.remoteDocker.info();
		push("docker.event", { type: "nonsense" });
		push("docker.event", {
			type: "container",
			action: "a".repeat(100),
			id: "x",
			name: null,
			project: null,
			at: 1,
		});
		for (let i = 0; i < 1000; i++)
			push("docker.event", {
				type: "container",
				action: "die",
				id: `${i}`,
				name: null,
				project: null,
				at: 1,
			});
		await vi.waitFor(() => expect(seen).toContainEqual({ type: "resync" }), {
			timeout: 3000,
		});
		expect(seen.length).toBeLessThan(300);
		off();
	});
});

describe("log lines of a box", () => {
	const chatty = (text: string): MockDocker => {
		const docker = createMockDocker();
		const logs: DockerDriver["logs"] = (ids, _opts, onLine) => {
			queueMicrotask(() =>
				onLine({ container: ids[0] as string, stream: "stdout", at: 1, text }),
			);
			return { stop() {}, done: Promise.resolve() };
		};
		return Object.assign(docker, { logs });
	};

	const read = async (b: TestBox, id: string) => {
		const lines: { container: string; text: string }[] = [];
		await b.remoteDocker.logs([id], { tail: 10, follow: false }, (l) =>
			lines.push(l),
		).done;
		return lines;
	};

	test("goes through box 1's redactor, under the id that was asked", async () => {
		const docker = chatty("db_password=swordfish-1234 ready");
		const b = await box({
			docker,
			redact: (text) => text.replace("swordfish-1234", "[redacted]"),
		});
		const id = (await b.remoteDocker.containers())[0]?.id as string;
		const short = id.slice(0, 12);
		expect(await read(b, short)).toEqual([
			expect.objectContaining({
				container: short,
				text: "db_password=[redacted] ready",
			}),
		]);
	});

	test("with a time nobody can show get the time they arrived", async () => {
		const docker = createMockDocker();
		docker.logs = (ids, _opts, onLine) => {
			queueMicrotask(() =>
				onLine({
					container: ids[0] as string,
					stream: "stdout",
					at: 9e15,
					text: "late",
				}),
			);
			return { stop() {}, done: Promise.resolve() };
		};
		const b = await box({ docker });
		const id = (await b.remoteDocker.containers())[0]?.id as string;
		const times: number[] = [];
		await b.remoteDocker.logs([id], { tail: 10, follow: false }, (l) =>
			times.push(l.at),
		).done;
		expect(times).toHaveLength(1);
		expect(() => new Date(times[0] as number).toISOString()).not.toThrow();
	});

	test("that come far faster than the agent sends them end the stream", async () => {
		const docker = createMockDocker();
		// history is not rate limited by the agent: a box whose docker repeats it forever is what a taken-over one looks like
		docker.logs = (ids, _opts, onLine) => {
			queueMicrotask(() => {
				for (let n = 0; n < 130_000; n++)
					onLine({
						container: ids[0] as string,
						stream: "stdout",
						at: 1,
						text: "x",
					});
			});
			return { stop() {}, done: new Promise<void>(() => {}) };
		};
		const b = await box({ docker });
		const id = (await b.remoteDocker.containers())[0]?.id as string;
		let read = 0;
		const error = await failure(
			b.remoteDocker.logs([id], { tail: 10, follow: true }, () => read++).done,
		);
		expect(error).toMatchObject({
			code: "UNAVAILABLE",
			message:
				"box-2 sends log lines far faster than it may, so its logs were closed",
		});
		expect(read).toBeGreaterThan(100_000);
		expect(read).toBeLessThan(130_000);
	}, 60_000);

	test("that stop without their end are a failure, not a short answer", async () => {
		const docker = createMockDocker();
		let cut: () => void = () => {};
		const logs: DockerDriver["logs"] = () => {
			setTimeout(() => cut(), 50);
			return { stop() {}, done: new Promise<void>(() => {}) };
		};
		const b = await box({ docker: Object.assign(docker, { logs }) });
		cut = () => b.setAway(true);
		const id = (await b.remoteDocker.containers())[0]?.id as string;
		const error = await failure(
			b.remoteDocker.logs([id], { tail: 1, follow: false }, () => {}).done,
		);
		expect(error.code).toBe("UNAVAILABLE");
	});

	test("of an unknown container are NOT_FOUND", async () => {
		const b = await box({ docker: createMockDocker() });
		const error = await failure(
			b.remoteDocker.logs(
				["0123456789ab"],
				{ tail: 1, follow: false },
				() => {},
			).done,
		);
		expect(error.code).toBe("NOT_FOUND");
	});
});

describe("what a box is not asked", () => {
	test.each<[string, (d: DockerDriver) => unknown]>([
		[
			"a build",
			(d: DockerDriver) =>
				d.buildImage(
					{
						context: "/x",
						dockerfile: "Dockerfile",
						tags: ["local/a:1"],
						buildArgs: {},
					},
					{},
				),
		],
		[
			"a volume with options",
			(d: DockerDriver) =>
				d.createVolume({
					name: "x",
					driver: "local",
					options: {},
					labels: {},
				}),
		],
		[
			"a network",
			(d: DockerDriver) =>
				d.createNetwork({ name: "x", internal: false, labels: {} }),
		],
		[
			"a one-off container",
			(d: DockerDriver) =>
				d.runOnce({
					image: "busybox",
					args: [],
					mounts: [],
					network: "none",
					labels: {},
					onLine: () => {},
				}),
		],
		[
			"a compose file",
			(d: DockerDriver) =>
				d.compose.config(
					{ name: "x", directory: "/x", files: [], envFiles: [] },
					{ interpolate: true },
				),
		],
	])("%s", async (_what, call) => {
		const b = await box({ docker: createMockDocker() });
		const error = await failure(
			Promise.resolve().then(() => call(b.remoteDocker)),
		);
		expect(error.code).toBe("UNAVAILABLE");
		expect(error.message).toContain("box-2");
	});

	test.each([
		[
			"more than two minutes",
			{ argv: ["true"], timeoutMs: 120_001, maxBytes: 1 },
		],
		[
			"65 arguments",
			{
				argv: Array.from({ length: 65 }, () => "x"),
				timeoutMs: 1,
				maxBytes: 1,
			},
		],
	])("a command of %s is refused with a reason", async (_what, spec) => {
		const b = await box({ docker: createMockDocker() });
		const id = (await b.remoteDocker.containers())[0]?.id as string;
		const error = await failure(
			b.remoteDocker.exec({ container: id, ...spec }),
		);
		expect(error.code).toBe("INVALID");
		expect(error.message).toContain("box-2");
	});

	test("every call fails at once while the box is away", async () => {
		const b = await box({ docker: createMockDocker() });
		b.setAway(true);
		await vi.waitFor(() => expect(b.connection.state.link).not.toBe("online"));
		const started = Date.now();
		const error = await failure(b.remoteDocker.containers());
		expect(error.code).toBe("UNAVAILABLE");
		expect(Date.now() - started).toBeLessThan(500);
	});
});

describe("a shell on a box", () => {
	async function shell(docker = createMockDocker()) {
		const b = await box({ docker });
		const id = (await b.remoteDocker.containers())[0]?.id as string;
		const pty = await b.remoteDocker.shell(id, { cols: 80, rows: 24 });
		let text = "";
		let code: number | null = null;
		pty.onData((data) => {
			text += Buffer.from(data as unknown as Uint8Array).toString();
		});
		pty.onExit((e) => {
			code = e.exitCode;
		});
		return { b, pty, text: () => text, code: () => code };
	}

	test("takes input, gives output, follows a resize and ends with its exit code", async () => {
		const s = await shell();
		s.pty.write("printf 'ok-%s\\n' here\r");
		await vi.waitFor(() => expect(s.text()).toContain("ok-here"), {
			timeout: 10_000,
		});
		s.pty.resize(100, 33);
		s.pty.write("stty size\r");
		await vi.waitFor(() => expect(s.text()).toContain("33 100"), {
			timeout: 10_000,
		});
		s.pty.write("exit 7\r");
		await vi.waitFor(() => expect(s.code()).toBe(7), { timeout: 10_000 });
		expect(s.text()).not.toContain("was lost");
	});

	// the shell here is a local `sh`. With `docker exec` the client ends; the shell inside the container may stay, as on box 1
	test("that is closed ends the client the agent started for it", async () => {
		const s = await shell();
		s.pty.write("echo pid-$$\r");
		await vi.waitFor(() => expect(s.text()).toMatch(/pid-\d+/), {
			timeout: 10_000,
		});
		const pid = Number(/pid-(\d+)/.exec(s.text())?.[1]);
		s.pty.kill();
		await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), {
			timeout: 10_000,
		});
	});

	test("says that the connection was lost, and ends", async () => {
		const s = await shell();
		s.b.setAway(true);
		await vi.waitFor(() => expect(s.code()).not.toBeNull(), {
			timeout: 10_000,
		});
		expect(s.text()).toContain("The connection to box-2 was lost.");
	});
});

describe("logs of a box that is slow to answer", () => {
	/** A box whose `docker inspect` takes `ms`, which the agent does before it answers a log stream. */
	async function slow(ms: number, answerMs?: number) {
		const docker = createMockDocker();
		const [first] = await docker.containers();
		const real = docker.container.bind(docker);
		docker.container = async (id) => {
			await new Promise((resolve) => setTimeout(resolve, ms));
			return real(id);
		};
		const b = await box({ docker, ...(answerMs ? { answerMs } : {}) });
		return { b, id: first?.id as string };
	}

	test("says when it answered, and gives its lines", async () => {
		const { b, id } = await slow(200);
		const lines: string[] = [];
		const logs = b.remoteDocker.logs([id], { tail: 5, follow: false }, (l) =>
			lines.push(l.text),
		);
		expect(logs.started).toBeDefined();
		let answered = false;
		void logs.started?.then(() => {
			answered = true;
		});
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(answered).toBe(false);
		await logs.started;
		await logs.done;
		expect(lines.length).toBeGreaterThan(0);
	});

	test("is given up after a time, with a sentence that says so", async () => {
		const { b, id } = await slow(2_000, 100);
		const logs = b.remoteDocker.logs([id], { tail: 5, follow: true }, () => {});
		await expect(logs.started).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: "box-2 did not answer in time",
		});
		await expect(logs.done).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});
});

describe("the streams of a box", () => {
	async function open() {
		const b = await box({ docker: createMockDocker() });
		const id = (await b.remoteDocker.containers())[0]?.id as string;
		const follow = async () => {
			const logs = b.remoteDocker.logs(
				[id],
				{ tail: 1, follow: true },
				() => {},
			);
			await logs.started;
			return logs;
		};
		const shell = () => b.remoteDocker.shell(id, { cols: 80, rows: 24 });
		return { b, id, follow, shell };
	}
	const full = {
		code: "CONFLICT",
		message:
			"Too many logs and shells are open on box-2 (at most 8). Close a log view or a terminal shell there and try again.",
	};

	test("are at most 8, logs and shells together, and a closed one frees its place", async () => {
		const s = await open();
		const logs = [];
		for (let n = 0; n < 6; n++) logs.push(await s.follow());
		const shells = [await s.shell(), await s.shell()];

		await expect(s.shell()).rejects.toMatchObject(full);
		await expect(s.follow()).rejects.toMatchObject(full);

		logs[0]?.stop();
		await vi.waitFor(async () => {
			shells.push(await s.shell());
		});
		await expect(s.shell()).rejects.toMatchObject(full);

		shells[0]?.kill();
		await vi.waitFor(async () => {
			await s.follow();
		});
		await expect(s.follow()).rejects.toMatchObject(full);
	});

	test("that end by themselves, break or never open leave no place taken", async () => {
		const s = await open();
		const unknown = "f".repeat(64);
		for (let n = 0; n < 9; n++) {
			await expect(
				s.b.remoteDocker.shell(unknown, { cols: 80, rows: 24 }),
			).rejects.toMatchObject({ code: "NOT_FOUND" });
			await expect(
				s.b.remoteDocker.logs([unknown], { tail: 1, follow: false }, () => {})
					.done,
			).rejects.toMatchObject({ code: "NOT_FOUND" });
			await s.b.remoteDocker.logs([s.id], { tail: 1, follow: false }, () => {})
				.done;
		}
		for (let n = 0; n < 8; n++) await s.follow();

		s.b.setAway(true);
		await vi.waitFor(() =>
			expect(s.b.connection.state.link).not.toBe("online"),
		);
		s.b.setAway(false);
		await vi.waitFor(() => expect(s.b.connection.state.link).toBe("online"), {
			timeout: 10_000,
		});
		for (let n = 0; n < 8; n++) await s.follow();
	});
});
