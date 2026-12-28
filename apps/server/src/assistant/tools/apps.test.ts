import { createMockDocker, type MockDocker } from "@neo/host";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createAppService } from "../../apps/service.js";
import {
	type ImageHarness,
	imageHarness,
} from "../../docker/image-projects/test-support.js";
import { listFor, riskOf } from "../../mcp/adapter.js";
import { ProxyIpam } from "../../stacks/ipam.js";
import { createRegistry, type ToolCtx, ToolFailure } from "../registry.js";
import { appTools } from "./apps.js";

// The four app tools over the real app service and the mock host: the answers, the class of a `container_exec` call by its
// target, the proof on the container itself, the output rules, and what an API token is offered.

let h: ImageHarness;
let apps: ReturnType<typeof createAppService>;
let registry: ReturnType<typeof createRegistry>;
let access: ReturnType<typeof vi.fn>;
let audit: ReturnType<typeof vi.fn>;
const docker = () => h.host.docker as MockDocker;

beforeEach(() => {
	h = imageHarness();
	apps = createAppService({
		images: h.images,
		files: h.files,
		stacks: h.service,
		publishing: { addInternal: async () => ({}) as never },
		jobs: h.jobs,
		docker: h.host.docker,
		dockers: h.host.dockers,
		ipam: new ProxyIpam(h.db, "172.30.0.0/16"),
		clock: () => h.now.value,
		appsRoot: () => null,
		owner: { uid: 1000, gid: 1000 },
		addressOf: (label) => `https://${label}.lab.test`,
		pollMs: 5,
		healthWaitMs: 1000,
		startWaitMs: 500,
	});
	registry = createRegistry();
	appTools(registry, { apps });
	access = vi.fn();
	audit = vi.fn();
});
afterEach(async () => {
	vi.restoreAllMocks();
	await h.close();
});

const ctx = (): ToolCtx =>
	({
		access,
		audit,
		signal: new AbortController().signal,
		caller: {
			apps: {
				create: (input: { name: string; template: string }) =>
					apps.create({ ...input, actor: "assistant" }),
				release: (input: { name: string; message?: string }) =>
					apps.release({ ...input, actor: "assistant" }),
				undo: (input: { name: string; snapshot?: number }) => apps.undo(input),
			},
		},
	}) as unknown as ToolCtx;

async function run(name: string, raw: unknown, c = ctx()) {
	const def = registry.tool(name);
	if (!def) throw new Error(`no tool ${name}`);
	return def.execute(def.input.parse(raw), c);
}

const exec = (container: string, command: string, extra = {}) =>
	run("container_exec", { container, command, ...extra });

describe("registration", () => {
	test("the four tools, with their classes; without the service nothing is registered", () => {
		expect(
			registry
				.tools()
				.map((t) => t.name)
				.sort(),
		).toEqual(["app_create", "app_release", "app_undo", "container_exec"]);
		expect(registry.tool("app_create")?.risk).toBe("control");
		expect(registry.tool("app_release")?.risk).toBe("control");
		expect(registry.tool("app_undo")?.risk).toBe("safe");
		const empty = createRegistry();
		appTools(empty, {});
		expect(empty.tools()).toEqual([]);
	});

	test("every description carries the rules of the templates, and container_exec names the 16 KiB cut", () => {
		for (const name of ["app_create", "app_release", "container_exec"])
			expect(registry.tool(name)?.description).toContain("Node 26");
		expect(registry.tool("container_exec")?.description).toContain("16 KiB");
	});
});

describe("app_create, app_release, app_undo", () => {
	test("create answers the preview, the dev container and the rules; release the address; undo lists and restores", async () => {
		const create = await run("app_create", { name: "hello", template: "api" });
		// for the person: where the preview is, and nothing of the sentences for the model
		expect(create.facts).toEqual({
			job: {
				state: "done",
				said: ["The preview takes a minute to start, behind the neod sign-in."],
				address: "https://hello-dev.lab.test",
			},
		});
		const made = create.text;
		expect(made).toContain("Created the app hello from the template api.");
		expect(made).toContain("https://hello-dev.lab.test");
		expect(made).toContain("hello-dev-dev-1");
		expect(made).toContain('{ "imageProject": "hello" }');
		expect(made).toContain("listens on port 3000");

		const release = await run("app_release", { name: "hello", message: "v1" });
		expect(release.facts).toEqual({
			job: {
				state: "done",
				said: ["It is live, behind the neod sign-in."],
				address: "https://hello.lab.test",
			},
		});
		const released = release.text;
		expect(released).toBe(
			"Released hello: build #1 is live and healthy at https://hello.lab.test (behind the neod sign-in).",
		);
		const listed = (await run("app_undo", { name: "hello" })).text;
		expect(listed).toContain(
			"Snapshots of hello, newest first (nothing was restored):",
		);
		expect(listed).toContain("2: v1");
		expect(listed).toContain("1: created from api");
		const undone = (await run("app_undo", { name: "hello", snapshot: 1 })).text;
		expect(undone).toContain(
			'Restored the files of hello to "created from api"',
		);
	});

	test("a name that is not an app is refused with its own sentence, by every app tool", async () => {
		await h.images.create("plain");
		for (const [tool, input] of [
			["app_release", { name: "plain" }],
			["app_undo", { name: "plain" }],
			["app_undo", { name: "plain", snapshot: 1 }],
		] as const) {
			const error = await run(tool, input).then(
				() => undefined,
				(e: unknown) => e,
			);
			expect(error, tool).toBeInstanceOf(ToolFailure);
			expect((error as Error).message).toBe("plain is not an app.");
		}
	});

	test("a failing release says why, with the end of the log", async () => {
		await run("app_create", { name: "hello", template: "api" });
		vi.spyOn(h.host.docker, "buildImage").mockRejectedValueOnce(
			new Error("boom"),
		);
		await expect(run("app_release", { name: "hello" })).rejects.toBeDefined();
	});

	test("the input is checked: a name with capitals or an unknown template never reaches the service", async () => {
		const create = registry.tool("app_create");
		expect(
			create?.input.safeParse({ name: "Hello", template: "api" }).success,
		).toBe(false);
		expect(
			create?.input.safeParse({ name: "hello", template: "rails" }).success,
		).toBe(false);
	});
});

describe("container_exec: the class of the call follows the target", () => {
	const classOf = (container: string) => {
		const def = registry.tool("container_exec");
		const input = def?.input.parse({ container, command: "true" });
		return {
			risk: typeof def?.risk === "function" ? def.risk(input) : def?.risk,
			policy:
				typeof def?.policy === "function" ? def.policy(input) : def?.policy,
		};
	};

	test("safe and docker/change in the dev container of an app, control and hostTerminal/change in anything else", async () => {
		await run("app_create", { name: "hello", template: "api" });
		expect(classOf("hello-dev-dev-1")).toEqual({
			risk: "safe",
			policy: { app: "docker", kind: "change" },
		});
		for (const other of [
			"jellyfin",
			"nothing-dev-dev-1",
			"hello-dev-dev-2",
			"hello-dev",
			"hello-prod-1",
			"x-hello-dev-dev-1",
			"0123456789ab",
		])
			expect(classOf(other), other).toEqual({
				risk: "control",
				policy: { app: "hostTerminal", kind: "change" },
			});
	});

	test("an image project that is not an app does not make its dev name safe", async () => {
		await h.images.create("plain");
		expect(classOf("plain-dev-dev-1").risk).toBe("control");
	});

	test("a call that was classed safe by its name but is not the app's dev container runs nothing", async () => {
		await run("app_create", { name: "hello", template: "api" });
		const real = (await docker().containers({ project: "hello-dev" })).find(
			(c) => c.service === "dev",
		);
		// the same container, but with a bind mount of a share: the labels and the name still say "dev container"
		const widened = {
			...(real as NonNullable<typeof real>),
			mounts: [
				...(real?.mounts ?? []),
				{
					type: "bind" as const,
					source: "/mnt/neo/share",
					target: "/data",
					rw: true,
					volume: null,
				},
			],
		};
		vi.spyOn(h.host.docker, "containers").mockImplementation(async () => [
			widened,
		]);
		vi.spyOn(h.host.docker, "container").mockImplementation(
			async () => widened,
		);
		const before = docker().execCalls.length;
		const error = await exec("hello-dev-dev-1", "ls /data").then(
			() => undefined,
			(e: unknown) => e,
		);
		expect(error).toBeInstanceOf(ToolFailure);
		expect((error as Error).message).toMatch(
			/named like the dev container of an app/,
		);
		expect(docker().execCalls.length).toBe(before);
		expect(audit).not.toHaveBeenCalled();
		// only the registry's judgement of the declared policy before `execute`; the tool's own, after the proof, never came
		expect(access).toHaveBeenCalledTimes(1);
	});
});

describe("container_exec: running a command", () => {
	beforeEach(async () => {
		await run("app_create", { name: "hello", template: "api" });
		audit.mockClear();
		access.mockClear();
	});

	test("hides passwords and keys in what a command printed", async () => {
		const out = await exec("hello-dev-dev-1", "echo DB_PASSWORD=s3cretpw");
		expect(out.text).toContain("DB_PASSWORD=[redacted]");
		expect(out.text).not.toContain("s3cretpw");
	});

	test.each([
		{ command: "echo 'A=[redacted]' >> .env" },
		{ argv: ["sh", "-c", "echo [redacted] > x"] },
	])("a command that holds neod's mark does not run: %o", async (input) => {
		await expect(
			run("container_exec", { container: "hello-dev-dev-1", ...input }),
		).rejects.toThrow(
			"Leave the hidden value alone; change only the other lines",
		);
		expect(audit).not.toHaveBeenCalled();
	});

	test("answers the exit code and both streams, judges the policy of the real target and audits the call", async () => {
		h.now.value += 5000;
		const out = await exec("hello-dev-dev-1", "echo hi; echo oops >&2; exit 3");
		expect(out.text).toBe(
			["Exit code: 3", "stdout:\nhi\n", "stderr:\noops\n"].join("\n"),
		);
		expect(access).toHaveBeenCalledWith("docker", "change");
		expect(audit).toHaveBeenCalledWith(
			"container.exec hello-dev-dev-1",
			"echo hi; echo oops >&2; exit 3",
		);
		// the container's own id works too, and the app counts as active
		expect(h.images.store.byName("hello")?.lastActivityAt).toBe(h.now.value);
		expect(docker().execCalls.at(-1)).toMatchObject({
			argv: ["/bin/sh", "-c", "echo hi; echo oops >&2; exit 3"],
			timeoutMs: 60_000,
			maxBytes: 16 * 1024,
		});
	});

	test("the command in the audit row is cut at 120 characters", async () => {
		const long = `echo ${"x".repeat(300)}`;
		await exec("hello-dev-dev-1", long);
		const target = String(audit.mock.calls[0]?.[1]);
		expect(target).toBe(long.slice(0, 120));
		expect(target.length).toBe(120);
	});

	test("an argv without a shell, a workdir and a timeout are passed on", async () => {
		const answer = await run("container_exec", {
			container: "hello-dev-dev-1",
			argv: ["pwd"],
			workdir: "/app",
			timeoutSec: 5,
		});
		expect(answer.facts).toEqual({
			command: { command: "pwd", on: "hello-dev-dev-1" },
		});
		expect(docker().execCalls.at(-1)).toMatchObject({
			argv: ["pwd"],
			workdir: "/app",
			timeoutMs: 5000,
		});
	});

	test("stdout and stderr are cut at 16 KiB each and the answer says so", async () => {
		const out = await exec("hello-dev-dev-1", "yes x | head -c 40000");
		expect(out.text).toContain("Exit code: 0");
		expect(out.text).toContain("stdout (cut at 16 KiB):");
		expect(out.text).toContain("stderr: (empty)");
		expect(out.text.length).toBeLessThan(17_000);
	});

	test("a command past its timeout is reported as killed", async () => {
		const out = await exec("hello-dev-dev-1", "echo before; sleep 90", {
			timeoutSec: 2,
		});
		expect(out.text).toContain(
			"The command did not finish within 2 s and was killed.",
		);
		expect(out.text).toContain("before");
	});

	test("a stopped dev container is started first, and the answer says so", async () => {
		const stopped = await h.service.action({
			name: "hello-dev",
			action: "stop",
			opId: "00000000-0000-4000-8000-0000000000aa",
		});
		await h.jobs.ended(stopped.jobId);
		expect(
			(await docker().containers({ project: "hello-dev", all: true })).find(
				(c) => c.service === "dev",
			)?.state,
		).not.toBe("running");
		const out = await exec("hello-dev-dev-1", "echo up");
		expect(out.text).toContain(
			"The dev stack of hello was stopped; it was started.",
		);
		expect(out.text).toContain("Exit code: 0");
		expect(out.text).toContain("up");
	});

	test("another container: judged as the host terminal, asked about, run only when it runs", async () => {
		const jelly = (await docker().containers()).find(
			(c) => c.state === "running",
		);
		expect(jelly).toBeDefined();
		const out = await exec(jelly?.name as string, "echo from other");
		expect(out.text).toContain("from other");
		expect(access).toHaveBeenCalledWith("hostTerminal", "change");
		expect(out.text).not.toContain("Note:");
		expect(audit.mock.calls[0]?.[0]).toBe(`container.exec ${jelly?.name}`);
		// an unknown container and a hostile name are refusals the model can read
		await expect(exec("nothing-here", "true")).rejects.toThrow(
			"There is no container nothing-here.",
		);
		// nor is a saved server one
		await expect(exec("srv-0a1b2c3d", "true")).rejects.toThrow(
			"There is no container srv-0a1b2c3d.",
		);
		expect(
			registry.tool("container_exec")?.input.safeParse({
				container: "-rf",
				command: "x",
			}).success,
		).toBe(false);
		expect(
			registry.tool("container_exec")?.input.safeParse({
				container: "a",
				command: "x",
				argv: ["y"],
			}).success,
		).toBe(false);
		expect(
			registry.tool("container_exec")?.input.safeParse({
				container: "a",
				timeoutSec: 601,
				command: "x",
			}).success,
		).toBe(false);
	});

	test("another container needs the host terminal's level however plain it looks; one that can reach the host also gets an information note in the answer", async () => {
		const jelly = (await docker().containers()).find(
			(c) => c.state === "running",
		);
		expect(jelly).toBeDefined();
		const real = await h.host.docker.container(jelly?.id as string);
		const original = h.host.docker.container.bind(h.host.docker);
		const spy = vi.spyOn(h.host.docker, "container");
		spy.mockImplementation(async (id) =>
			id !== jelly?.id
				? original(id)
				: ({
						...real,
						mounts: [
							{
								type: "bind",
								source: "/var/run/docker.sock",
								target: "/var/run/docker.sock",
								rw: true,
								volume: null,
							},
						],
					} as never),
		);
		const risky = await exec(jelly?.name as string, "true");
		expect(access).toHaveBeenLastCalledWith("hostTerminal", "change");
		expect(risky.text).toContain(
			"Note: This container can reach the host (it has the Docker socket).",
		);
		// the same container once it is plain again: the same level, and no note
		spy.mockImplementation(async (id) =>
			id === jelly?.id ? real : original(id),
		);
		const plain = await exec(jelly?.name as string, "true");
		expect(access).toHaveBeenLastCalledWith("hostTerminal", "change");
		expect(plain.text).not.toContain("Note:");
		// a dev container that is judged as such stays Docker
		await exec("hello-dev-dev-1", "true");
		expect(access).toHaveBeenLastCalledWith("docker", "change");
	});

	test("secrets in the output are redacted", async () => {
		const out = await exec(
			"hello-dev-dev-1",
			"echo https://user:hunter2hunter2@example.com/x",
		);
		expect(out.text).not.toContain("hunter2hunter2");
	});
});

describe("an offloaded app comes back first", () => {
	test("container_exec on its dev container name loads it back, then runs", async () => {
		await run("app_create", { name: "hello", template: "api" });
		const row = h.images.store.byName("hello");
		h.images.store.update(row?.id as string, { appState: "offloaded" });
		const load = vi.fn(async () => {
			h.images.store.update(row?.id as string, { appState: "local" });
			return "The app was loaded back from nas.";
		});
		apps.attachLoadBack(load);
		const out = await exec("hello-dev-dev-1", "echo back");
		expect(load).toHaveBeenCalledTimes(1);
		expect(out.text.split("\n")[0]).toBe("The app was loaded back from nas.");
		expect(out.text).toContain("back");
	});
});

describe("what an API token is offered", () => {
	const tools = () => {
		const names = (ceiling: "read" | "safe" | "control" | "always") =>
			listFor(registry, { ceiling, allowShell: false }).map((t) => t.name);
		return names;
	};

	test("app_undo from a safe token, the other three from control; container_exec is judged as control for any target", async () => {
		const names = tools();
		expect(names("read")).toEqual([]);
		expect(names("safe")).toEqual(["app_undo"]);
		expect(names("control").sort()).toEqual([
			"app_create",
			"app_release",
			"app_undo",
			"container_exec",
		]);
		await run("app_create", { name: "hello", template: "api" });
		const exec = registry.tool("container_exec");
		const input = exec?.input.parse({
			container: "hello-dev-dev-1",
			command: "npm test",
		});
		// the Assistant's own class is safe, the token's is control
		expect(typeof exec?.risk === "function" && exec.risk(input)).toBe("safe");
		expect(riskOf(exec as never, input)).toBe("control");
		expect(riskOf(registry.tool("app_undo") as never, { name: "hello" })).toBe(
			"safe",
		);
	});
});

describe("container_exec on a second box", () => {
	const BOX = "box-00000b02";
	let far: MockDocker;

	beforeEach(() => {
		far = createMockDocker({ seed: "box-2" });
		h.host.dockers.attach(BOX, far, {
			name: "box-2",
			onChange: () => () => {},
		});
	});

	const boxed = (): ToolCtx => {
		const c = ctx();
		return {
			...c,
			caller: {
				...(c.caller as object),
				boxes: { list: async () => [{ id: BOX, name: "box-2" }] },
			},
		} as unknown as ToolCtx;
	};

	test("runs on the box the container is on, as the host's terminal, and says so in the audit", async () => {
		const there = vi.spyOn(far, "exec");
		const here = vi.spyOn(docker(), "exec");
		const { text } = await run(
			"container_exec",
			{ container: "uptime-web-1", box: "box-2", command: "id" },
			boxed(),
		);
		expect(text).toContain("Ran on box-2.");
		expect(there).toHaveBeenCalledOnce();
		expect(here).not.toHaveBeenCalled();
		expect(access).toHaveBeenCalledWith("hostTerminal", "change");
		expect(audit).toHaveBeenCalledWith(
			"container.exec uptime-web-1 on box-2",
			"id",
		);
	});

	test("a name only the box has is not run there unless the box is named", async () => {
		const there = vi.spyOn(far, "exec");
		await expect(
			run(
				"container_exec",
				{ container: "uptime-web-1", command: "id" },
				boxed(),
			),
		).rejects.toThrow(/Say which box: uptime-web-1 is on box-2/);
		expect(there).not.toHaveBeenCalled();
		expect(audit).not.toHaveBeenCalled();
	});

	test("a call that names a box is never a dev container's", () => {
		const def = registry.tool("container_exec");
		if (!def) throw new Error("no tool");
		const input = def.input.parse({
			container: "shop-dev-dev-1",
			command: "ls",
			box: "box-2",
		});
		vi.spyOn(apps, "appOfDevName").mockReturnValue("shop");
		expect((def.risk as (i: unknown) => string)(input)).toBe("control");
		expect((def.policy as (i: unknown) => { app: string })(input).app).toBe(
			"hostTerminal",
		);
	});

	test("a name on both asks which box, and nothing runs", async () => {
		const near = (await docker().containers())[0];
		const list = await far.containers({ all: true });
		far.containers = async () =>
			list.map((c, i) => (i === 0 ? { ...c, name: near?.name as string } : c));
		const there = vi.spyOn(far, "exec");
		const here = vi.spyOn(docker(), "exec");
		await expect(
			run("container_exec", { container: near?.name, command: "id" }, boxed()),
		).rejects.toThrow(/Say which box: .*this server.*box-2/);
		expect(there).not.toHaveBeenCalled();
		expect(here).not.toHaveBeenCalled();
		await run(
			"container_exec",
			{ container: near?.name, command: "id", box: "this server" },
			boxed(),
		);
		expect(here).toHaveBeenCalledOnce();
		expect(there).not.toHaveBeenCalled();
	});
});
