import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { StackApplyWire } from "@neo/shared";
import { BOX_STACK_LIMITS } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { modelHashOf } from "../stacks/model-hash.js";
import { waitFor } from "../stacks/test-support.js";
import {
	APP_BUSY_TEXT,
	APP_IN_USE_TEXT,
	IMAGES_BUSY_TEXT,
} from "./stack-locks.js";
import { type TestStacks, testStacks } from "./stacks-rig.js";
import { startTestBox, type TestBox } from "./test-rig.js";

// Box 2's own checks: what it runs when box 1 (which it does not trust to have checked anything) hands it an apply.

const SECRET = "neo-box-secret-value-1";
const PASSWORD = "neo-registry-password-1";
const STACK = "abcdef123456";

let stacks: TestStacks;
let box: TestBox;

beforeEach(async () => {
	stacks = testStacks();
	box = await startTestBox({ docker: stacks.docker, stacks: stacks.deps });
});
afterEach(async () => {
	await box.stop();
	stacks.stop();
});

const client = () => box.remoteDocker.stacks;
const projectDir = (name = "web") => join(stacks.deps.roots.projects, name);

type Service = Record<string, unknown>;

/** An input as box 1 makes it: `service` is merged into the one service of the model. */
function inputOf(
	jobId: string,
	o: {
		stackId?: string;
		name?: string;
		service?: Service;
		top?: Record<string, unknown>;
		compose?: string;
		directPort?: number | null;
	} = {},
): StackApplyWire {
	const stackId = o.stackId ?? STACK;
	// the keys in the order Compose prints a model; the input's schema on the box keeps them in another
	const frozen = {
		name: o.name ?? "web",
		services: {
			web: {
				command: "sleep 3600",
				image: "traefik/whoami:latest",
				...o.service,
			},
		},
		...o.top,
	};
	const override = `services:\n  web:\n    labels:\n      dev.neo.stack: ${stackId}\n`;
	return {
		v: 1,
		jobId,
		stackId,
		name: o.name ?? "web",
		action: "deploy",
		revision: 1,
		sourceKind: "inline",
		commit: null,
		box: "box-00000b02",
		createdBy: "c0ffee",
		files: [
			{
				path: "compose.yaml",
				text:
					o.compose ?? "services:\n  web:\n    image: traefik/whoami:latest\n",
			},
		],
		env: { plain: { A: "1" }, secret: { TOKEN: SECRET } },
		frozen,
		frozenEnv: "",
		override,
		modelHash: modelHashOf(frozen, override, ""),
		directPort: o.directPort ?? null,
		hooks: { pre: "", post: "" },
		recreateNetworks: false,
		registryAuth: [
			{ host: "registry.example.com", username: "user", password: PASSWORD },
		],
		snapshot: { keepRevs: [1], previousCommit: null, exclude: [] },
		proxyIps: {},
		remove: null,
		service: null,
	};
}

const startOf = (input: StackApplyWire, over: Record<string, unknown> = {}) =>
	client().applyStart(
		{
			jobId: input.jobId,
			stackId: input.stackId,
			name: input.name,
			action: "deploy",
		},
		Buffer.from(JSON.stringify({ ...input, ...over })),
	);

/** Starts and waits for the unit to end. */
async function run(input: StackApplyWire) {
	await startOf(input);
	await stacks.ended(input.jobId);
	return await client().status(input.jobId);
}

/** Every file below `dir`, with its text. */
function filesUnder(dir: string): [string, string][] {
	if (!existsSync(dir)) return [];
	return readdirSync(dir, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => {
			const path = join(entry.parentPath, entry.name);
			return [path, readFileSync(path, "latin1")];
		});
}

describe("an apply on a second box", () => {
	test("runs as its own unit; the input is gone and secrets are only in their 0600 files", async () => {
		const status = await run(inputOf("job000000001"));
		expect(status).toMatchObject({ state: "succeeded", percent: 100 });
		expect(status.result?.images).toHaveLength(1);
		const containers = await stacks.docker.containers({ project: "web" });
		expect(containers.map((c) => c.labels["dev.neo.stack"])).toEqual([STACK]);
		const job = join(stacks.deps.jobsRoot, "job000000001");
		expect(existsSync(join(job, "input.json"))).toBe(false);
		const withSecret = filesUnder(stacks.base)
			.filter(([, text]) => text.includes(SECRET))
			.map(([path]) => path);
		expect(withSecret).toEqual([
			join(stacks.deps.roots.state, STACK, "secrets.env"),
		]);
		expect(statSync(withSecret[0] as string).mode & 0o077).toBe(0);
		expect(
			filesUnder(stacks.base).filter(([, text]) => text.includes(PASSWORD)),
		).toEqual([]);
		const log = await client().log("job000000001", 0);
		expect(log.text).not.toContain(SECRET);
		expect(log.more).toBe(false);
		const owner = JSON.parse(
			readFileSync(join(stacks.deps.roots.state, STACK, "owner.json"), "utf8"),
		);
		expect(owner).toEqual({
			stackId: STACK,
			name: "web",
			box: "box-00000b02",
			createdBy: "c0ffee",
		});
	});

	test("the model may arrive with its keys in another order", async () => {
		const input = inputOf("job000000001", {
			top: { volumes: { data: { name: "web_data" } } },
			service: { volumes: [{ type: "volume", source: "data", target: "/d" }] },
		});
		const { web } = input.frozen.services as Record<string, object>;
		await startOf(input, {
			frozen: {
				volumes: input.frozen.volumes,
				services: {
					web: Object.fromEntries(Object.entries(web ?? {}).reverse()),
				},
				name: "web",
			},
		});
		await stacks.ended(input.jobId);
		await expect(client().status(input.jobId)).resolves.toMatchObject({
			state: "succeeded",
		});
	});

	test("a model with one other value than the one hashed is refused", async () => {
		const input = inputOf("job000000001");
		await startOf(input, {
			frozen: {
				name: "web",
				services: {
					web: { command: "sleep 3601", image: "traefik/whoami:latest" },
				},
			},
		});
		await stacks.ended(input.jobId);
		await expect(client().status(input.jobId)).resolves.toMatchObject({
			state: "failed",
			message: "The input of this deploy was changed on the way",
		});
		expect(stacks.ups).toEqual([]);
	});

	test("the same job started twice runs once", async () => {
		const input = inputOf("job000000001");
		await expect(startOf(input)).resolves.toEqual({ started: true });
		await expect(startOf(input)).resolves.toEqual({ started: false });
		await stacks.ended(input.jobId);
		await expect(startOf(input)).resolves.toEqual({ started: false });
		expect(stacks.ups).toEqual(["web"]);
	});

	test("a second apply of the stack is refused while a unit runs, and runs after it", async () => {
		const hold = stacks.holdAt("up");
		await startOf(inputOf("job000000001"));
		await hold.reached;
		await expect(startOf(inputOf("job000000002"))).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(existsSync(join(stacks.deps.jobsRoot, "job000000002"))).toBe(false);
		hold.release();
		await stacks.ended("job000000001");
		await expect(run(inputOf("job000000002"))).resolves.toMatchObject({
			state: "succeeded",
		});
	});

	test("the files of another app of that name are left alone", async () => {
		await run(inputOf("job000000001"));
		const owner = join(stacks.deps.roots.state, STACK, "owner.json");
		const before = readFileSync(owner, "utf8");
		await expect(
			startOf(inputOf("job000000002", { stackId: "bbbbbb222222" })),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(readFileSync(owner, "utf8")).toBe(before);
	});

	test.each([
		["empty", ""],
		["torn", '{"stackId":"abc'],
	])(
		"an owner file that is %s is left alone and said to be damaged",
		async (_how, text) => {
			const dir = join(stacks.deps.roots.state, STACK);
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, "owner.json"), text);
			await expect(run(inputOf("job000000001"))).resolves.toMatchObject({
				state: "failed",
				message: expect.stringMatching(
					/owner\.json is damaged.*Move it and .*web away/,
				),
			});
			expect(readFileSync(join(dir, "owner.json"), "utf8")).toBe(text);
			expect(stacks.ups).toEqual([]);
		},
	);

	test("a folder that is there without an owner is not taken", async () => {
		mkdirSync(projectDir(), { recursive: true });
		writeFileSync(join(projectDir(), "theirs"), "keep\n");
		const status = await run(inputOf("job000000001"));
		expect(status.state).toBe("failed");
		expect(status.message).toContain("is not this app's");
		expect(stacks.ups).toEqual([]);
		expect(readdirSync(projectDir())).toEqual(["theirs"]);
	});

	test("a Compose project of that name that neod did not put there is left alone", async () => {
		const before = await stacks.docker.containers({
			project: "uptime",
			all: true,
		});
		const status = await run(inputOf("job000000001", { name: "uptime" }));
		expect(status.state).toBe("failed");
		expect(stacks.ups).toEqual([]);
		await expect(
			stacks.docker.containers({ project: "uptime", all: true }),
		).resolves.toEqual(before);
		expect(existsSync(projectDir("uptime"))).toBe(false);
	});

	test("a port that something listens on fails the apply before up", async () => {
		stacks.listening.add(18080);
		const status = await run(
			inputOf("job000000001", {
				service: {
					ports: [{ target: 80, published: "18080", protocol: "tcp" }],
				},
				directPort: 18080,
			}),
		);
		expect(status.state).toBe("failed");
		expect(status.message).toContain("18080");
		expect(stacks.ups).toEqual([]);
	});

	test.each<[string, Parameters<typeof inputOf>[1], string]>([
		[
			"an absolute bind",
			{
				service: { volumes: [{ type: "bind", source: "/etc", target: "/e" }] },
			},
			"refused:outside",
		],
		[
			"a volume with driver options that names a device",
			{
				service: {
					volumes: [{ type: "volume", source: "d", target: "/d" }],
				},
				top: {
					volumes: {
						d: {
							name: "web_d",
							driver_opts: { type: "none", o: "bind", device: "/" },
						},
					},
				},
			},
			"refused:volume",
		],
		[
			"an env_file outside",
			{
				compose:
					"services:\n  web:\n    image: traefik/whoami:latest\n    env_file: /etc/shadow\n",
			},
			"refused:outside",
		],
		[
			"an env_file in the folder",
			{
				compose:
					"services:\n  web:\n    image: traefik/whoami:latest\n    env_file: ./web.env\n",
			},
			"refused:env-file",
		],
		[
			"a config read from outside",
			{ top: { configs: { c: { file: "/etc/shadow" } } } },
			"refused:outside",
		],
		[
			"an include",
			{
				compose:
					"include:\n  - /etc/other.yaml\nservices:\n  web:\n    image: traefik/whoami:latest\n",
			},
			"refused:outside",
		],
		["a build", { service: { build: { context: "." } } }, "refused:build"],
		[
			"a local image",
			{ service: { image: "local/app:latest" } },
			"refused:build",
		],
	])("%s is refused before anything runs", async (_what, o, code) => {
		const status = await run(inputOf("job000000001", o));
		expect(status.state).toBe("failed");
		expect(status.message.startsWith(code)).toBe(true);
		expect(stacks.ups).toEqual([]);
	});

	test("a link a container left in the folder cannot make a bind reach outside", async () => {
		await run(inputOf("job000000001"));
		stacks.ups.length = 0;
		symlinkSync("/", join(projectDir(), "data"));
		const status = await run(
			inputOf("job000000002", {
				service: {
					volumes: [
						{
							type: "bind",
							source: join(projectDir(), "data", "etc"),
							target: "/data",
						},
					],
				},
			}),
		);
		expect(status.message.startsWith("refused:outside")).toBe(true);
		expect(stacks.ups).toEqual([]);
	});

	test.each<[string, Service]>([
		["privileged", { privileged: true }],
		["the host network", { network_mode: "host" }],
		[
			"the Docker socket",
			{
				volumes: [
					{
						type: "bind",
						source: "/var/run/docker.sock",
						target: "/var/run/docker.sock",
					},
				],
			},
		],
	])("%s is allowed, as on this server", async (_what, service) => {
		await expect(
			run(inputOf("job000000001", { service })),
		).resolves.toMatchObject({ state: "succeeded" });
	});

	test.each<[string, Record<string, unknown>]>([
		["a path in the name", { name: "../web" }],
		[
			"a file outside the project",
			{ files: [{ path: "../compose.yaml", text: "x" }] },
		],
		["another job's id", { jobId: "job000000009" }],
		["hooks", { hooks: { pre: "true", post: "" } }],
		["a key it does not know", { extra: 1 }],
	])("an input with %s is refused and nothing is kept", async (_what, over) => {
		await expect(startOf(inputOf("job000000001"), over)).rejects.toMatchObject({
			code: "INVALID",
		});
		expect(filesUnder(stacks.base)).toEqual([]);
	});

	test("an input over the limit or not the one that was announced is refused", async () => {
		await expect(
			box.connection.stream("stack.apply.start", {
				jobId: "job000000001",
				stackId: STACK,
				name: "web",
				action: "deploy",
				bytes: BOX_STACK_LIMITS.INPUT_BYTES + 1,
				sha256: createHash("sha256").update("x").digest("hex"),
			}),
		).rejects.toThrow();
		const stream = await box.connection.stream("stack.apply.start", {
			jobId: "job000000001",
			stackId: STACK,
			name: "web",
			action: "deploy",
			bytes: 2,
			sha256: createHash("sha256").update("x").digest("hex"),
		});
		stream.write("{}");
		const chunks: Buffer[] = [];
		for await (const chunk of stream) chunks.push(chunk as Buffer);
		expect(Buffer.concat(chunks).toString()).toContain("did not arrive intact");
		expect(filesUnder(stacks.base)).toEqual([]);
	});

	test("a model changed on the way does not run", async () => {
		const input = inputOf("job000000001");
		await startOf(input, { override: `${input.override}# changed\n` });
		await stacks.ended(input.jobId);
		await expect(client().status(input.jobId)).resolves.toMatchObject({
			state: "failed",
		});
		expect(stacks.ups).toEqual([]);
	});
});

describe("while a deploy runs on the box", () => {
	/** The app is deployed, and its next apply is held where its containers are up and the job has not heard it. */
	async function deploying() {
		await run(inputOf("job000000001"));
		const hold = stacks.holdAt("after-up");
		await startOf(inputOf("job000000002"));
		await hold.reached;
		const [c] = await stacks.docker.containers({ project: "web" });
		if (!c) throw new Error("no container");
		return { id: c.id, release: hold.release };
	}
	const docker = () => box.remoteDocker;
	const refused = (message: string) => ({ code: "CONFLICT", message });
	const IMAGE = `sha256:${"a".repeat(64)}`;

	test.each(["stop", "restart", "start"] as const)(
		"%s of a container of the app is refused, and works after it",
		async (action) => {
			const { id, release } = await deploying();
			await expect(docker().containerAction(id, action)).rejects.toMatchObject(
				refused(APP_BUSY_TEXT),
			);
			release();
			await stacks.ended("job000000002");
			await expect(
				docker().containerAction(id, action),
			).resolves.toBeUndefined();
		},
	);

	test("no image goes until it is over", async () => {
		const { release } = await deploying();
		const before = (await stacks.docker.images()).length;
		await expect(docker().pruneImages({ all: true })).rejects.toMatchObject(
			refused(IMAGES_BUSY_TEXT),
		);
		await expect(docker().removeImage(IMAGE)).rejects.toMatchObject(
			refused(IMAGES_BUSY_TEXT),
		);
		expect(await stacks.docker.images()).toHaveLength(before);
		release();
		await stacks.ended("job000000002");
		await expect(docker().pruneImages({ all: false })).resolves.toMatchObject({
			removed: expect.any(Array),
		});
	});

	test("a unit that was killed keeps nothing away", async () => {
		const { id } = await deploying();
		await expect(docker().containerAction(id, "stop")).rejects.toMatchObject(
			refused(APP_BUSY_TEXT),
		);
		stacks.kill("job000000002");
		await expect(docker().containerAction(id, "stop")).resolves.toBeUndefined();
		await expect(docker().pruneImages({ all: false })).resolves.toBeDefined();
	});

	/** Holds every container action inside Docker until `release`. */
	function slowActions() {
		const act = stacks.docker.containerAction.bind(stacks.docker);
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const slow = { inside: 0, release: () => release() };
		stacks.docker.containerAction = async (id, action) => {
			slow.inside++;
			await gate;
			await act(id, action);
		};
		return slow;
	}

	test("power actions on one app run together, and a deploy starts and waits for them", async () => {
		await run(inputOf("job000000001"));
		const [c] = await stacks.docker.containers({ project: "web" });
		if (!c) throw new Error("no container");
		const slow = slowActions();
		const actions = [
			docker().containerAction(c.id, "stop"),
			docker().containerAction(c.id, "restart"),
		];
		await waitFor(() => slow.inside === 2, "both inside Docker");
		await expect(startOf(inputOf("job000000002"))).resolves.toEqual({
			started: true,
		});
		slow.release();
		await Promise.all(actions);
		await stacks.ended("job000000002");
		await expect(client().status("job000000002")).resolves.toMatchObject({
			state: "succeeded",
		});
	});

	test("a deploy that cannot get at the app says what is in its way", async () => {
		await run(inputOf("job000000001"));
		const [c] = await stacks.docker.containers({ project: "web" });
		const slow = slowActions();
		const action = docker().containerAction(c?.id ?? "", "stop");
		await waitFor(() => slow.inside === 1, "inside Docker");
		await expect(run(inputOf("job000000002"))).resolves.toMatchObject({
			state: "failed",
			message: APP_IN_USE_TEXT,
		});
		slow.release();
		await action;
	});

	test("of two starts at once, before either unit holds the app, one runs", async () => {
		// a job of the app that has ended and was not forgotten yet: both starts look at it before they hand over. A look at it
		// waits for the other start's look (or a moment), so that without the lock both would pass it at the same time.
		await run(inputOf("job000000001"));
		const active = stacks.deps.units.active.bind(stacks.deps.units);
		let looks = 0;
		let both = () => {};
		const together = new Promise<void>((resolve) => {
			both = resolve;
		});
		stacks.deps.units.active = async (id) => {
			if (id === "job000000001") {
				if (++looks === 2) both();
				await Promise.race([
					together,
					new Promise((done) => setTimeout(done, 200)),
				]);
			}
			return await active(id);
		};
		// the unit that starts stays: a start that looks later still sees it run
		const hold = stacks.holdAt("config");
		const answers = await Promise.allSettled([
			startOf(inputOf("job000000002")),
			startOf(inputOf("job000000003")),
		]);
		expect(answers.map((a) => a.status).sort()).toEqual([
			"fulfilled",
			"rejected",
		]);
		hold.release();
		await stacks.ended("job000000002");
		await stacks.ended("job000000003");
		expect(stacks.ups).toEqual(["web", "web"]);
	});
});

describe("following and stopping it", () => {
	test("a cancel before the start stops a late start for good", async () => {
		await client().cancel("job000000001");
		await expect(client().status("job000000001")).resolves.toMatchObject({
			state: "cancelled",
		});
		await expect(startOf(inputOf("job000000001"))).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(stacks.ups).toEqual([]);
		expect(existsSync(projectDir())).toBe(false);
	});

	test("a cancel stops a running unit", async () => {
		const hold = stacks.holdAt("pull");
		await startOf(inputOf("job000000001"));
		await hold.reached;
		await client().cancel("job000000001");
		await expect(client().status("job000000001")).resolves.toMatchObject({
			state: "cancelled",
		});
		expect(stacks.ups).toEqual([]);
	});

	test("a unit that was killed is interrupted at its step, and its job folder keeps no input", async () => {
		const hold = stacks.holdAt("up");
		await startOf(inputOf("job000000001"));
		await hold.reached;
		await expect(client().status("job000000001")).resolves.toMatchObject({
			state: "running",
		});
		await expect(client().forget("job000000001")).rejects.toMatchObject({
			code: "CONFLICT",
		});
		stacks.kill("job000000001");
		const status = await client().status("job000000001");
		expect(status.state).toBe("interrupted");
		expect(status.step).not.toBeNull();
		expect(
			existsSync(join(stacks.deps.jobsRoot, "job000000001", "input.json")),
		).toBe(false);
		await expect(client().list()).resolves.toEqual([
			{ id: "job000000001", kind: "stack.apply", state: "interrupted" },
		]);
		// nothing is left that stops the next one
		await expect(run(inputOf("job000000002"))).resolves.toMatchObject({
			state: "succeeded",
		});
		await client().forget("job000000001");
		await expect(client().status("job000000001")).resolves.toMatchObject({
			state: "unknown",
		});
	});

	/** A job folder as a power cut during its start leaves it: claimed, without a status, params missing or torn. */
	const halfStarted = (id: string, params: string | null): string => {
		const dir = join(stacks.deps.jobsRoot, id);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "input.json"), JSON.stringify(inputOf(id)));
		if (params !== null) writeFileSync(join(dir, "params.json"), params);
		return dir;
	};
	const later = (ms: number) => {
		stacks.deps.clock = () => Date.now() + ms;
	};

	test.each([
		["missing", null],
		["empty", ""],
		["torn", '{"kind":"stack.apply","sta'],
	])(
		"a start that was cut with its params %s is interrupted, takes a cancel and is cleaned",
		async (_how, params) => {
			const dir = halfStarted("job000000001", params);
			later(2 * 60_000);
			await expect(client().status("job000000001")).resolves.toMatchObject({
				state: "interrupted",
			});
			expect(existsSync(join(dir, "input.json"))).toBe(false);
			await client().cancel("job000000001");
			await expect(client().status("job000000001")).resolves.toMatchObject({
				state: "cancelled",
			});
			await expect(run(inputOf("job000000002"))).resolves.toMatchObject({
				state: "succeeded",
			});
			await client().forget("job000000001");
			expect(existsSync(dir)).toBe(false);
		},
	);

	test("a cancel completes while such a start still looks as if it were under way", async () => {
		const dir = halfStarted("job000000001", null);
		await client().cancel("job000000001");
		await expect(client().status("job000000001")).resolves.toMatchObject({
			state: "cancelled",
		});
		expect(existsSync(join(dir, "input.json"))).toBe(false);
	});

	test("a half started folder nobody asked about goes after 14 days", async () => {
		const dir = halfStarted("job000000001", "");
		later(15 * 24 * 3_600_000);
		await client().list();
		expect(existsSync(dir)).toBe(false);
	});

	test("a job nobody forgot goes after 14 days", async () => {
		await run(inputOf("job000000001"));
		await expect(client().list()).resolves.toHaveLength(1);
		stacks.deps.clock = () => Date.now() + 15 * 24 * 3_600_000;
		await expect(client().list()).resolves.toEqual([]);
		expect(existsSync(join(stacks.deps.jobsRoot, "job000000001"))).toBe(false);
	});

	test("job.* reaches only the apply jobs of the box", async () => {
		const other = join(stacks.deps.jobsRoot, "other0000001");
		mkdirSync(other, { recursive: true });
		writeFileSync(join(other, "params.json"), '{"kind":"backup.run"}');
		writeFileSync(join(other, "log"), "line\n");
		await expect(client().log("other0000001", 0)).resolves.toMatchObject({
			text: "",
		});
		await expect(client().cancel("other0000001")).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await client().forget("other0000001");
		expect(existsSync(other)).toBe(true);
		await expect(client().list()).resolves.toEqual([]);
	});

	test("a box without stacks says so", async () => {
		const bare = await startTestBox({ docker: stacks.docker });
		await expect(bare.remoteDocker.stacks.list()).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		await bare.stop();
	});
});

describe("a delete or an action on a second box", () => {
	const deployed = async () => {
		await run(inputOf("job000000001"));
	};
	const stateDir = () => join(stacks.deps.roots.state, STACK);
	const owner = () => join(stateDir(), "owner.json");
	const containers = () =>
		stacks.docker.containers({ project: "web", all: true });

	/** Sends a unit as box 1 would, and waits for its end. */
	async function unit(
		jobId: string,
		action: "remove" | "start" | "stop",
		over: Record<string, unknown> = {},
	) {
		const id = { jobId, stackId: STACK, name: "web" };
		const input = {
			v: 1,
			...id,
			action,
			...(action === "remove"
				? { removeVolumes: true, removeProjectDir: true }
				: { service: null }),
			...over,
		};
		await client().applyStart(
			{
				...id,
				stackId: (over.stackId as string) ?? STACK,
				action,
			} as never,
			Buffer.from(JSON.stringify(input)),
		);
		await stacks.ended(jobId);
		return await client().status(jobId);
	}

	/** Nothing of the app went. */
	async function untouched() {
		expect((await containers()).map((c) => c.state)).toEqual(["running"]);
		expect(existsSync(join(projectDir(), "compose.yaml"))).toBe(true);
		expect(existsSync(join(stateDir(), "secrets.env"))).toBe(true);
	}
	const failed = (part: string) => ({
		state: "failed",
		message: expect.stringContaining(part),
	});

	test("a delete removes the containers, the folder and the state", async () => {
		await deployed();
		await expect(unit("job000000009", "remove")).resolves.toMatchObject({
			state: "succeeded",
		});
		expect(await containers()).toEqual([]);
		expect(existsSync(projectDir())).toBe(false);
		expect(existsSync(stateDir())).toBe(false);
		// asked again after it was done: there is nothing, and that is fine
		await expect(unit("job000000010", "remove")).resolves.toMatchObject({
			state: "succeeded",
		});
	});

	test("is refused without the owner file", async () => {
		await deployed();
		rmSync(owner());
		await expect(unit("job000000009", "remove")).resolves.toMatchObject(
			failed("cannot tell that the files of web on this box are this app"),
		);
		await untouched();
	});

	test.each([
		["missing", () => rmSync(owner()), () => [projectDir(), stateDir()]],
		[
			"damaged",
			() => writeFileSync(owner(), "{"),
			() => [owner(), projectDir()],
		],
	])(
		"with the owner file %s, doing what the refusal says gets the app deleted",
		async (_what, spoil, away) => {
			await deployed();
			spoil();
			const [first, second] = away() as [string, string];
			const refused = await unit("job000000009", "remove");
			expect(refused.message).toContain(`Move `);
			expect(refused.message).toContain(
				"away, deploy the app once more, then delete it",
			);
			renameSync(first, join(stacks.base, "away-1"));
			renameSync(second, join(stacks.base, "away-2"));
			await run(inputOf("job000000010"));
			await expect(unit("job000000011", "remove")).resolves.toMatchObject({
				state: "succeeded",
			});
			expect(await containers()).toEqual([]);
			expect(existsSync(stateDir())).toBe(false);
		},
	);

	test.each([
		["another name", { name: "blog" }],
		["another id and name", { stackId: "999999999999", name: "blog" }],
	])("is refused with %s in the owner file", async (_what, other) => {
		await deployed();
		writeFileSync(
			owner(),
			JSON.stringify({
				stackId: STACK,
				box: "box-00000b02",
				createdBy: "x",
				...other,
			}),
		);
		await expect(unit("job000000009", "remove")).resolves.toMatchObject(
			failed("belong to another app"),
		);
		await untouched();
	});

	test("of an app that is not the one whose files these are is refused at once", async () => {
		await deployed();
		await expect(
			unit("job000000009", "remove", { stackId: "999999999999" }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await untouched();
	});

	test.each(["{", ""])(
		"is refused with an owner file that reads %j",
		async (text) => {
			await deployed();
			writeFileSync(owner(), text);
			await expect(unit("job000000009", "remove")).resolves.toMatchObject(
				failed("owner.json is damaged"),
			);
			await untouched();
		},
	);

	test("removes the project's networks also when compose cannot take it down", async () => {
		await deployed();
		const networks = async () =>
			(await stacks.docker.networks()).map((n) => n.name);
		expect(await networks()).toContain("web_default");
		const docker = stacks.deps.docker as NonNullable<typeof stacks.deps.docker>;
		docker.compose.down = async () => {
			throw new Error("compose is broken");
		};
		await expect(unit("job000000009", "remove")).resolves.toMatchObject({
			state: "succeeded",
		});
		expect(await containers()).toEqual([]);
		expect(await networks()).not.toContain("web_default");
	});

	// what a container that runs as root leaves in a folder below the app's: this box's user cannot remove it
	test("says what to do about a folder it may not remove, and either way out works", async () => {
		await deployed();
		const locked = join(projectDir(), "data");
		mkdirSync(locked);
		writeFileSync(join(locked, "by-the-container"), "x");
		chmodSync(locked, 0o500);
		try {
			const refused = await unit("job000000009", "remove");
			expect(refused).toMatchObject(
				failed("holds files that neod may not remove"),
			);
			expect(refused.message).toContain("without removing its folder");
			expect(existsSync(join(stateDir(), "owner.json"))).toBe(true);
			await expect(
				unit("job000000010", "remove", { removeProjectDir: false }),
			).resolves.toMatchObject({ state: "succeeded" });
			expect(existsSync(join(locked, "by-the-container"))).toBe(true);
			expect(existsSync(stateDir())).toBe(false);
		} finally {
			chmodSync(locked, 0o700);
		}
	});

	test("never goes through a link put in place of the project folder", async () => {
		await deployed();
		const outside = join(stacks.base, "precious");
		mkdirSync(outside);
		writeFileSync(join(outside, "keep.txt"), "keep");
		rmSync(projectDir(), { recursive: true, force: true });
		symlinkSync(outside, projectDir());
		await expect(unit("job000000009", "remove")).resolves.toMatchObject(
			failed("is a link or not a folder"),
		);
		expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("keep");
		// nothing was taken down either
		expect((await containers()).map((c) => c.state)).toEqual(["running"]);
	});

	test("a link inside the folder goes as a link: what it points to stays", async () => {
		await deployed();
		const outside = join(stacks.base, "precious");
		mkdirSync(outside);
		writeFileSync(join(outside, "keep.txt"), "keep");
		symlinkSync(outside, join(projectDir(), "data-link"));
		await expect(unit("job000000009", "remove")).resolves.toMatchObject({
			state: "succeeded",
		});
		expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("keep");
	});

	test("never goes through a link put in place of the state folder", async () => {
		await deployed();
		const moved = join(stacks.base, "moved-state");
		renameSync(stateDir(), moved);
		symlinkSync(moved, stateDir());
		await expect(unit("job000000009", "remove")).resolves.toMatchObject(
			failed("is a link or not a folder"),
		);
		expect(existsSync(join(moved, "secrets.env"))).toBe(true);
		expect((await containers()).map((c) => c.state)).toEqual(["running"]);
	});

	test("leaves a Compose project of that name that neod did not put there alone", async () => {
		const foreign = join(stacks.base, "foreign.yaml");
		writeFileSync(
			foreign,
			"services:\n  web:\n    image: traefik/whoami:latest\n",
		);
		await stacks.docker.compose.up(
			{ name: "web", directory: stacks.base, files: [foreign], envFiles: [] },
			{
				pull: "never",
				build: false,
				wait: false,
				waitTimeoutS: 1,
				onLine: () => {},
			},
		);
		const before = await containers();
		expect(before.length).toBeGreaterThan(0);
		await expect(unit("job000000009", "remove")).resolves.toMatchObject(
			failed("neod leaves it alone"),
		);
		expect(await containers()).toEqual(before);
	});

	test("an action needs the files of this app, and looks again for a link before it starts anything", async () => {
		await expect(unit("job000000008", "start")).resolves.toMatchObject(
			failed("has not been deployed yet"),
		);
		await run(inputOf("job000000001", { service: { volumes: [] } }));
		await expect(unit("job000000002", "stop")).resolves.toMatchObject({
			state: "succeeded",
		});
		await expect(unit("job000000003", "start")).resolves.toMatchObject({
			state: "succeeded",
		});
		rmSync(owner());
		await expect(unit("job000000004", "stop")).resolves.toMatchObject(
			failed("has not been deployed yet"),
		);
		expect((await containers()).map((c) => c.state)).toEqual(["running"]);
	});

	test("a start is refused when a bind of the app became a link out of its folder", async () => {
		await run(
			inputOf("job000000001", {
				service: {
					volumes: [
						{
							type: "bind",
							source: join(projectDir(), "data"),
							target: "/data",
						},
					],
				},
			}),
		);
		await unit("job000000002", "stop");
		rmSync(join(projectDir(), "data"), { recursive: true, force: true });
		symlinkSync("/", join(projectDir(), "data"));
		await expect(unit("job000000003", "start")).resolves.toMatchObject(
			failed("outside"),
		);
		expect((await containers()).map((c) => c.state)).toEqual(["exited"]);
	});
});
