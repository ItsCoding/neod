import { PassThrough } from "node:stream";
import { NeoError } from "@neo/shared";
import { describe, expect, test } from "vitest";
import type { ComposeProject, HostExec, SpawnStream } from "../ports.js";
import { createDockerCli } from "./cli.js";
import { composeArgv, createComposeRunner, withProjectEnv } from "./compose.js";

const project: ComposeProject = {
	name: "blog",
	directory: "/srv/stacks/blog",
	files: [
		"/srv/stacks/blog/compose.yaml",
		"/var/lib/neo/stacks/s1/override.yaml",
	],
	envFiles: [
		"/srv/stacks/blog/.env",
		"/var/lib/neo/stacks/s1/stack.env",
		"/var/lib/neo/stacks/s1/secrets.env",
	],
};

const noSpawn: SpawnStream = () => {
	throw new Error("unexpected spawn");
};

function runner(
	script: (args: string[]) => { code: number; stdout: string; stderr: string },
) {
	const calls: string[][] = [];
	const exec: HostExec = async (_file, args) => {
		calls.push(args);
		return script(args);
	};
	return { runner: createComposeRunner(createDockerCli(exec, noSpawn)), calls };
}

describe("composeArgv", () => {
	test("composeArgv matches the D3 shape", () => {
		expect(composeArgv(project, "up", ["--detach"])).toEqual([
			"docker",
			"compose",
			"--ansi",
			"never",
			"--progress",
			"plain",
			"--project-name",
			"blog",
			"--project-directory",
			"/srv/stacks/blog",
			"-f",
			"/srv/stacks/blog/compose.yaml",
			"-f",
			"/var/lib/neo/stacks/s1/override.yaml",
			"--env-file",
			"/srv/stacks/blog/.env",
			"--env-file",
			"/var/lib/neo/stacks/s1/stack.env",
			"--env-file",
			"/var/lib/neo/stacks/s1/secrets.env",
			"up",
			"--detach",
		]);
	});

	test("the project .env is listed first only when it exists", () => {
		const neo = ["/n/stack.env", "/n/secrets.env"];
		expect(withProjectEnv("/srv/stacks/blog", neo, () => true)).toEqual([
			"/srv/stacks/blog/.env",
			...neo,
		]);
		expect(withProjectEnv("/srv/stacks/blog/", neo, () => false)).toEqual(neo);
	});

	test("the project directory is passed as given: a compose file in a subfolder keeps its own folder", () => {
		const sub: ComposeProject = {
			...project,
			directory: "/srv/stacks/news/deploy/neo",
			files: ["/srv/stacks/news/deploy/neo/compose.yaml"],
		};
		const argv = composeArgv(sub, "config");
		expect(argv[argv.indexOf("--project-directory") + 1]).toBe(
			"/srv/stacks/news/deploy/neo",
		);
		expect(argv[argv.indexOf("-f") + 1]).toBe(
			"/srv/stacks/news/deploy/neo/compose.yaml",
		);
	});

	test("relative paths, odd names and odd verbs are refused", () => {
		expect(() => composeArgv({ ...project, directory: "rel" }, "up")).toThrow();
		expect(() =>
			composeArgv({ ...project, files: ["x.yaml"] }, "up"),
		).toThrow();
		expect(() => composeArgv({ ...project, name: "-x" }, "up")).toThrow();
		expect(() => composeArgv({ ...project, name: "A b" }, "up")).toThrow();
		expect(() => composeArgv(project, "up; rm")).toThrow();
	});

	test("commandLine quotes a path with spaces", () => {
		const { runner: r } = runner(() => ({ code: 0, stdout: "", stderr: "" }));
		const line = r.commandLine(
			{
				...project,
				directory: "/srv/stacks/my blog",
				files: ["/srv/stacks/my blog/it's.yaml"],
			},
			"ps",
		);
		expect(line).toContain("'/srv/stacks/my blog'");
		expect(line).toContain("'/srv/stacks/my blog/it'\\''s.yaml'");
		expect(line.startsWith("'docker' 'compose' '--ansi' 'never'")).toBe(true);
		expect(line.endsWith("'ps'")).toBe(true);
	});
});

describe("the runner", () => {
	test("config asks for JSON, adds --no-interpolate on request and returns the warnings", async () => {
		const { runner: r, calls } = runner(() => ({
			code: 0,
			stdout: JSON.stringify({ services: { web: { image: "x" } } }),
			stderr: 'level=warning msg="The \\"X\\" variable is not set"\n',
		}));
		const done = await r.config(project, { interpolate: true });
		expect(Object.keys(done.model.services)).toEqual(["web"]);
		expect(done.warnings).toHaveLength(1);
		expect(calls[0]?.slice(-3)).toEqual(["config", "--format", "json"]);
		await r.config(project, { interpolate: false });
		expect(calls[1]?.slice(-4)).toEqual([
			"config",
			"--format",
			"json",
			"--no-interpolate",
		]);
	});

	test("mergedText asks for the merged YAML without filling anything in", async () => {
		// biome-ignore lint/suspicious/noTemplateCurlyInString: compose syntax
		const yaml = "name: blog\nservices:\n  web:\n    image: ${IMAGE}\n";
		const { runner: r, calls } = runner(() => ({
			code: 0,
			stdout: yaml,
			stderr: 'level=warning msg="The \\"IMAGE\\" variable is not set"\n',
		}));
		expect(await r.mergedText(project)).toBe(yaml);
		expect(["docker", ...(calls[0] ?? [])]).toEqual(
			composeArgv(project, "config", [
				"--no-interpolate",
				"--no-env-resolution",
			]),
		);
		expect(calls[0]).not.toContain("--format");
	});

	test("mergedText of a Compose without the flag is an error", async () => {
		const { runner: r } = runner(() => ({
			code: 16,
			stdout: "",
			stderr: "unknown flag: --no-env-resolution\n",
		}));
		await expect(r.mergedText(project)).rejects.toBeInstanceOf(NeoError);
	});

	test("config of a broken file is INVALID with one line", async () => {
		const { runner: r } = runner(() => ({
			code: 1,
			stdout: "",
			stderr: "yaml: line 3: did not find expected ',' or ']'\nmore\n",
		}));
		await expect(
			r.config(project, { interpolate: true }),
		).rejects.toMatchObject({
			code: "INVALID",
			message: "yaml: line 3: did not find expected ',' or ']'",
		});
	});

	test("action with services puts them after --", async () => {
		const calls: string[][] = [];
		const { spawn } = streamingSpawn(calls, 0);
		const r = createComposeRunner(
			createDockerCli(async () => ({ code: 0, stdout: "", stderr: "" }), spawn),
		);
		await r.action(project, "restart", {
			services: ["web", "db"],
			onLine: () => {},
		});
		expect(calls[0]?.slice(-4)).toEqual(["restart", "--", "web", "db"]);
		await expect(
			r.action(project, "restart", { services: ["-rf"], onLine: () => {} }),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("pull with services names only those, after --; without services it pulls the project", async () => {
		const calls: string[][] = [];
		const { spawn } = streamingSpawn(calls, 0);
		const r = createComposeRunner(
			createDockerCli(async () => ({ code: 0, stdout: "", stderr: "" }), spawn),
		);
		await r.pull(project, { onLine: () => {} });
		await r.pull(project, { services: ["web", "db"], onLine: () => {} });
		const verb = (c: string[] | undefined) => c?.slice(c.indexOf("pull")) ?? [];
		expect(verb(calls[0])).toEqual(["pull"]);
		expect(verb(calls[1])).toEqual(["pull", "--", "web", "db"]);
		await expect(
			r.pull(project, { services: ["-rf"], onLine: () => {} }),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("up builds the verb arguments of the card", async () => {
		const calls: string[][] = [];
		const { spawn } = streamingSpawn(calls, 0);
		const r = createComposeRunner(
			createDockerCli(async () => ({ code: 0, stdout: "", stderr: "" }), spawn),
		);
		await r.up(project, {
			pull: "missing",
			build: true,
			wait: true,
			waitTimeoutS: 90,
			services: ["web"],
			onLine: () => {},
		});
		const verb = calls[0]?.indexOf("up") ?? -1;
		expect(calls[0]?.slice(verb)).toEqual([
			"up",
			"--detach",
			"--remove-orphans",
			"--pull",
			"missing",
			"--build",
			"--wait",
			"--wait-timeout",
			"90",
			"--",
			"web",
		]);
	});

	test("up can make the containers without starting one, and then waits for nothing", async () => {
		const calls: string[][] = [];
		const { spawn } = streamingSpawn(calls, 0);
		const r = createComposeRunner(
			createDockerCli(async () => ({ code: 0, stdout: "", stderr: "" }), spawn),
		);
		await r.up(project, {
			pull: "never",
			build: false,
			noStart: true,
			wait: true,
			waitTimeoutS: 90,
			onLine: () => {},
		});
		expect(calls[0]?.slice(calls[0].indexOf("up"))).toEqual([
			"up",
			"--detach",
			"--remove-orphans",
			"--pull",
			"never",
			"--no-start",
			"--force-recreate",
		]);
	});

	test("up can do what comes before the start alone: nothing is made anew that is as it should be, and it waits for nothing", async () => {
		const calls: string[][] = [];
		const { spawn } = streamingSpawn(calls, 0);
		const r = createComposeRunner(
			createDockerCli(async () => ({ code: 0, stdout: "", stderr: "" }), spawn),
		);
		await r.up(project, {
			pull: "never",
			build: false,
			createOnly: true,
			wait: true,
			waitTimeoutS: 90,
			noDeps: true,
			services: ["web"],
			onLine: () => {},
		});
		expect(calls[0]?.slice(calls[0].indexOf("up"))).toEqual([
			"up",
			"--detach",
			"--remove-orphans",
			"--pull",
			"never",
			"--no-start",
			"--no-deps",
			"--",
			"web",
		]);
	});

	test("up makes every container again when their layers are gone, started or not", async () => {
		const calls: string[][] = [];
		const { spawn } = streamingSpawn(calls, 0);
		const r = createComposeRunner(
			createDockerCli(async () => ({ code: 0, stdout: "", stderr: "" }), spawn),
		);
		const how = {
			pull: "missing" as const,
			build: false,
			wait: true,
			waitTimeoutS: 90,
			onLine: () => {},
		};
		await r.up(project, { ...how, recreate: true });
		await r.up(project, { ...how, recreate: true, noStart: true });
		const [started, off] = calls.map((argv) => argv.slice(argv.indexOf("up")));
		expect(started).toContain("--force-recreate");
		expect(started).toContain("--wait");
		expect(started).not.toContain("--no-start");
		expect(off?.filter((a) => a === "--force-recreate")).toHaveLength(1);
		expect(off).toContain("--no-start");
		// a container that is not started never gets healthy
		expect(off).not.toContain("--wait");
	});

	test("down maps --volumes and a failure to the mapped error", async () => {
		const calls: string[][] = [];
		const { spawn } = streamingSpawn(
			calls,
			1,
			"Error response from daemon: network blog_default has active endpoints",
		);
		const r = createComposeRunner(
			createDockerCli(async () => ({ code: 0, stdout: "", stderr: "" }), spawn),
		);
		await expect(
			r.down(project, { volumes: true, onLine: () => {} }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(calls[0]?.slice(-3)).toEqual([
			"down",
			"--remove-orphans",
			"--volumes",
		]);
	});

	test("ps lists ids and inspects them; no containers means no inspect", async () => {
		const { runner: r, calls } = runner((args) =>
			args.includes("ps")
				? { code: 0, stdout: "", stderr: "" }
				: { code: 0, stdout: "[]", stderr: "" },
		);
		expect(await r.ps(project)).toEqual([]);
		expect(calls).toHaveLength(1);
	});
});

/** A spawn that records the argv (without `docker`), prints `output` on stderr and exits with `code`. */
function streamingSpawn(calls: string[][], code: number, output = "") {
	const spawn: SpawnStream = (_file, args) => {
		calls.push(args);
		const out = new PassThrough();
		const err = new PassThrough();
		let cb: ((c: number | null) => void) | null = null;
		queueMicrotask(() => {
			if (output) err.write(`${output}\n`);
			out.end();
			err.end();
			cb?.(code);
		});
		return {
			stdout: out,
			stderr: err,
			kill() {},
			onExit(f) {
				cb = f;
			},
		};
	};
	return { spawn };
}
