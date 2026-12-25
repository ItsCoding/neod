import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { NeoError } from "@neo/shared/errors";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { HostExec, SpawnStream } from "../ports.js";
import { createDockerCli } from "./cli.js";
import { createComposeRunner } from "./compose.js";
import { isWallError } from "./errors.js";
import {
	type ComposeWall,
	createComposeWall,
	type WallDenial,
	type WallGrant,
	type WallState,
} from "./wall.js";

const scratch = mkdtempSync(join(tmpdir(), "neo-wall-cli-"));
afterEach(() => rmSync(join(scratch, "x"), { recursive: true, force: true }));

interface Asked {
	args: string[];
	env: Record<string, string>;
	grant: WallGrant;
	/** Whether the temporary folder was there when the call was made. */
	tmp: boolean;
}

/** A wall that says how it was asked; `command` puts `--` before the plain docker line. */
function fakeWall(
	o: { state?: WallState | Error; command?: Error; denied?: WallDenial } = {},
) {
	const asked: Asked[] = [];
	const seen: string[] = [];
	const wall: ComposeWall = {
		async state() {
			if (o.state instanceof Error) throw o.state;
			return o.state ?? { on: true };
		},
		async command(args, env, grant) {
			asked.push({
				args,
				env: { ...env },
				grant,
				tmp: env.TMPDIR !== undefined && existsSync(env.TMPDIR),
			});
			if (o.command) throw o.command;
			return { file: "setpriv", args: ["--", "docker", ...args] };
		},
		async denied(output) {
			seen.push(output);
			return o.denied ?? null;
		},
	};
	return { wall, asked, seen };
}

type Answer = { code: number; stdout?: string; stderr?: string } | Error;

function fakeExec(answer: Answer = { code: 0 }) {
	const calls: { file: string; args: string[] }[] = [];
	const exec: HostExec = async (file, args) => {
		calls.push({ file, args });
		if (answer instanceof Error) throw answer;
		return { stdout: "", stderr: "", ...answer };
	};
	return { exec, calls };
}

/** A child that ends with `code` after writing `lines`; `code` "never" runs until it is killed. */
function fakeSpawn(code: number | null | "never", lines: string[] = []) {
	const calls: {
		file: string;
		args: string[];
		env?: Record<string, string>;
	}[] = [];
	let killed = 0;
	const spawn: SpawnStream = (file, args, opts) => {
		calls.push({ file, args, ...(opts?.env ? { env: opts.env } : {}) });
		const stdout = new PassThrough();
		const stderr = new PassThrough();
		let onExit: (code: number | null) => void = () => {};
		const end = (status: number | null) => {
			stdout.end();
			stderr.end();
			onExit(status);
		};
		return {
			stdout,
			stderr,
			// as a real child: the exit comes later
			kill: () => {
				killed++;
				setImmediate(() => end(null));
			},
			onExit: (listener: (code: number | null) => void) => {
				onExit = listener;
				if (code !== "never")
					setImmediate(() => {
						for (const line of lines) stderr.write(`${line}\n`);
						end(code);
					});
			},
		} as unknown as ReturnType<SpawnStream>;
	};
	return { spawn, calls, killed: () => killed };
}

const noSpawn: SpawnStream = () => {
	throw new Error("unexpected spawn");
};
const grant: WallGrant = { write: ["/srv/stacks/blog"], read: [] };
const failure = async (call: Promise<unknown>) => {
	try {
		await call;
	} catch (error) {
		return error as NeoError;
	}
	throw new Error("the call did not fail");
};

describe("a limited call", () => {
	test("is started through setpriv; one that names no grant is exactly as before", async () => {
		const { wall, asked } = fakeWall();
		const { exec, calls } = fakeExec();
		const cli = createDockerCli(exec, noSpawn, { wall });
		await cli.run(["compose", "config"], { wall: grant });
		await cli.run(["ps"]);
		expect(calls).toEqual([
			{ file: "setpriv", args: ["--", "docker", "compose", "config"] },
			{ file: "docker", args: ["ps"] },
		]);
		expect(asked).toHaveLength(1);
	});

	test("runs as it always did where the server cannot limit it", async () => {
		for (const why of ["off", "sandbox", "kernel", "no-tool"] as const) {
			const { wall, asked } = fakeWall({ state: { on: false, why } });
			const { exec, calls } = fakeExec();
			await createDockerCli(exec, noSpawn, { wall }).run(["compose", "ps"], {
				wall: grant,
			});
			const spawn = fakeSpawn(0);
			await createDockerCli(exec, spawn.spawn, { wall }).stream(
				["compose", "up"],
				{ onLine: () => {}, wall: { ...grant, temp: true } },
			);
			expect(calls).toEqual([{ file: "docker", args: ["compose", "ps"] }]);
			expect(spawn.calls[0]?.file).toBe("docker");
			expect(spawn.calls[0]?.env?.TMPDIR).toBeUndefined();
			expect(asked).toEqual([]);
		}
	});

	test.each([
		["the rules cannot be made", { command: new Error("no such thing") }],
		["the server cannot be asked", { state: new Error("no such thing") }],
	])("is not started when %s", async (_what, broken) => {
		const { wall } = fakeWall(broken);
		const { exec, calls } = fakeExec();
		const spawn = fakeSpawn(0);
		const cli = createDockerCli(exec, spawn.spawn, { wall });
		for (const call of [
			cli.run(["compose", "config"], { wall: grant }),
			cli.stream(["compose", "up"], { onLine: () => {}, wall: grant }),
		]) {
			const error = await failure(call);
			expect(isWallError(error)).toBe(true);
			expect(error.message).toBe(
				"neod could not limit what Compose may read, so it did not start it: no such thing.",
			);
		}
		expect(calls).toEqual([]);
		expect(spawn.calls).toEqual([]);
	});

	test("docker missing behind setpriv is still docker missing", async () => {
		const said = "setpriv: failed to execute docker: No such file or directory";
		const { wall } = fakeWall();
		const cli = createDockerCli(
			fakeExec({ code: 127, stderr: `${said}\n` }).exec,
			fakeSpawn(127, [said]).spawn,
			{ wall },
		);
		for (const call of [
			cli.run(["compose", "config"], { wall: grant }),
			cli.stream(["compose", "up"], { onLine: () => {}, wall: grant }),
		]) {
			const error = await failure(call);
			expect(error.message).toBe("docker is not installed");
			expect(error.code).toBe("UNAVAILABLE");
			expect(isWallError(error)).toBe(false);
		}
	});

	test("setpriv giving up before docker says the call could not be limited", async () => {
		const { wall } = fakeWall();
		const cli = createDockerCli(
			fakeExec({ code: 127, stderr: "setpriv: adding landlock rule failed\n" })
				.exec,
			noSpawn,
			{ wall },
		);
		const error = await failure(
			cli.raw(["compose", "config"], { wall: grant }),
		);
		expect(isWallError(error)).toBe(true);
		expect(error.message).toContain("adding landlock rule failed");
	});

	test("another failure comes back as it is", async () => {
		const { wall } = fakeWall();
		const answer = { code: 1, stderr: "yaml: line 3: did not find a key\n" };
		const cli = createDockerCli(fakeExec(answer).exec, noSpawn, { wall });
		await expect(
			cli.raw(["compose", "config"], { wall: grant }),
		).resolves.toEqual({ stdout: "", ...answer });
		// a container that says setpriv among other things is not setpriv giving up
		const spawn = fakeSpawn(1, [" Container web  Error", "setpriv: no"]);
		await expect(
			createDockerCli(fakeExec().exec, spawn.spawn, { wall }).stream(
				["compose", "up"],
				{ onLine: () => {}, wall: grant },
			),
		).resolves.toMatchObject({ code: 1 });
	});

	test("a refused path ends the call with the sentence about it", async () => {
		const { wall, seen } = fakeWall({ denied: { path: "/srv/x.env" } });
		const lines: string[] = [];
		const cli = createDockerCli(
			fakeExec({ code: 1, stderr: "open /srv/x.env: permission denied" }).exec,
			fakeSpawn(1, ["open /srv/x.env: permission denied"]).spawn,
			{ wall },
		);
		for (const call of [
			cli.run(["compose", "config"], { wall: grant, compose: true }),
			cli.stream(["compose", "up"], {
				onLine: (l) => lines.push(l),
				wall: grant,
			}),
		]) {
			const error = await failure(call);
			expect(isWallError(error)).toBe(true);
			expect(error.message).toContain("It tried to open /srv/x.env");
		}
		expect(seen).toHaveLength(2);
		// the output still reaches the log
		expect(lines).toEqual(["open /srv/x.env: permission denied"]);
	});

	test("a timeout and a cancel name docker, not setpriv", async () => {
		const { wall } = fakeWall();
		const late = fakeExec(
			new NeoError("UNAVAILABLE", "setpriv did not finish in time"),
		);
		const cli = createDockerCli(late.exec, noSpawn, { wall });
		const error = await failure(
			cli.run(["compose", "config"], { wall: grant }),
		);
		expect(error.message).toBe("docker did not finish in time");

		const hung = fakeSpawn("never");
		const streaming = createDockerCli(fakeExec().exec, hung.spawn, { wall });
		await expect(
			streaming.stream(["compose", "up"], {
				onLine: () => {},
				timeoutMs: 10,
				wall: grant,
			}),
		).rejects.toThrow("docker did not finish in time");
		const abort = new AbortController();
		const running = streaming.stream(["compose", "up"], {
			onLine: () => {},
			signal: abort.signal,
			wall: grant,
		});
		// cancelled while it runs
		await vi.waitFor(() => expect(hung.calls).toHaveLength(2));
		abort.abort();
		await expect(running).rejects.toThrow("docker was cancelled");
		expect(hung.killed()).toBe(2);
	});

	/** A real wall over a folder that never answers (a share whose server is gone). */
	function silentShare(answerMs: number) {
		const probe: HostExec = async (_file, args) =>
			args.at(-1) === "/etc/passwd"
				? { code: 1, stdout: "", stderr: "cat: Permission denied\n" }
				: { code: 0, stdout: "", stderr: "" };
		return createComposeWall({
			exec: probe,
			answerMs,
			paths: {
				real: (path) =>
					path.startsWith("/srv/stacks/blog")
						? new Promise(() => {})
						: Promise.resolve(null),
				readable: async () => true,
				make: async () => {},
			},
		});
	}

	test("a stack folder that does not answer gets no rule, and the call is still made", async () => {
		const spawn = fakeSpawn(0);
		const cli = createDockerCli(fakeExec().exec, spawn.spawn, {
			wall: silentShare(20),
		});
		const lines: string[] = [];
		await cli.stream(["compose", "stop"], {
			onLine: (line) => lines.push(line),
			wall: grant,
		});
		expect(lines).toEqual([
			"/srv/stacks/blog did not answer within 5 seconds: Compose is started without it",
		]);
		expect(spawn.calls[0]?.file).toBe("setpriv");
		expect(spawn.calls[0]?.args.join(" ")).not.toContain("/srv/stacks/blog");
		expect(spawn.calls[0]?.args.slice(-3)).toEqual([
			"docker",
			"compose",
			"stop",
		]);
	});

	test("a call that builds says the longer wait it gave a folder", async () => {
		const cli = createDockerCli(fakeExec().exec, fakeSpawn(0).spawn, {
			// (a test does not wait 30 s: what the line says is what is asserted)
			wall: createComposeWall({
				exec: async (_file, args) =>
					args.at(-1) === "/etc/passwd"
						? { code: 1, stdout: "", stderr: "cat: Permission denied\n" }
						: { code: 0, stdout: "", stderr: "" },
				buildAnswerMs: 20,
				paths: {
					real: (path) =>
						path.startsWith("/srv/stacks/blog")
							? new Promise(() => {})
							: Promise.resolve(null),
					readable: async () => true,
					make: async () => {},
				},
			}),
		});
		const lines: string[] = [];
		await cli.stream(["compose", "up"], {
			onLine: (line) => lines.push(line),
			wall: { ...grant, must: [] },
		});
		expect(lines).toEqual([
			"/srv/stacks/blog did not answer within 30 seconds: Compose is started without it",
		]);
	});

	test("a cancel while a path is looked at ends the call, and nothing is started", async () => {
		const spawn = fakeSpawn(0);
		const cli = createDockerCli(fakeExec().exec, spawn.spawn, {
			wall: silentShare(60_000),
		});
		const abort = new AbortController();
		const running = cli.stream(["compose", "up"], {
			onLine: () => {},
			signal: abort.signal,
			wall: grant,
		});
		setTimeout(() => abort.abort(), 10);
		await expect(running).rejects.toThrow("docker was cancelled");
		expect(spawn.calls).toEqual([]);
	});

	test("a failed build whose words name no path: the folders it reads are asked about", async () => {
		const exec: HostExec = async (_file, args) =>
			args.at(-1) === "/etc/passwd"
				? { code: 1, stdout: "", stderr: "cat: Permission denied\n" }
				: {
						code: 0,
						stdout: JSON.stringify({
							services: { web: { build: { context: "/srv/more" } } },
						}),
						stderr: "",
					};
		const wall = createComposeWall({
			exec,
			paths: {
				real: async (path) => ({ path, dir: true }),
				readable: async () => true,
				make: async () => {},
			},
		});
		const spawn = fakeSpawn(1, [
			" Image web:1 Building",
			"failed to solve: failed to read dockerfile: open Dockerfile: no such file or directory",
		]);
		const runner = createComposeRunner(
			createDockerCli(exec, spawn.spawn, { wall }),
		);
		const project = {
			name: "web",
			directory: "/srv/stacks/web",
			files: ["/srv/stacks/web/compose.yaml"],
			envFiles: [],
		};
		const error = await failure(
			runner.up(project, {
				pull: "never",
				build: true,
				wait: false,
				waitTimeoutS: 1,
				onLine: () => {},
			}),
		);
		expect(isWallError(error)).toBe(true);
		expect(error.message).toContain("The build tried to read /srv/more,");
	});

	test("a temporary folder that cannot be removed does not replace the result of the call", async () => {
		const { wall } = fakeWall();
		let locked = "";
		const spawn = fakeSpawn(0);
		const cli = createDockerCli(
			fakeExec().exec,
			(file, args, opts) => {
				// a folder in it that nothing may be removed from
				locked = join(opts?.env?.TMPDIR as string, "left");
				mkdirSync(locked);
				writeFileSync(join(locked, "file"), "x");
				chmodSync(locked, 0o500);
				return spawn.spawn(file, args, opts);
			},
			{ wall, tmpDir: scratch },
		);
		await expect(
			cli.stream(["build", "."], {
				onLine: () => {},
				wall: { ...grant, temp: true },
			}),
		).resolves.toMatchObject({ code: 0 });
		chmodSync(locked, 0o700);
	});

	test.each([
		["ends well", 0],
		["fails", 1],
		["is stopped", "never"],
	] as const)(
		"a build gets a temporary folder of its own, gone after it %s",
		async (_what, code) => {
			const { wall, asked } = fakeWall();
			const spawn = fakeSpawn(code);
			const cli = createDockerCli(fakeExec().exec, spawn.spawn, {
				wall,
				tmpDir: scratch,
			});
			await cli
				.stream(["build", "."], {
					onLine: () => {},
					timeoutMs: 20,
					wall: { ...grant, temp: true },
				})
				.catch(() => {});
			const tmp = asked[0]?.env.TMPDIR as string;
			expect(tmp.startsWith(join(scratch, "neo-docker-"))).toBe(true);
			expect(asked[0]?.tmp).toBe(true);
			expect(spawn.calls[0]?.env?.TMPDIR).toBe(tmp);
			expect(existsSync(tmp)).toBe(false);
		},
	);
});

describe("what each Compose call may open", () => {
	const project = {
		name: "blog",
		directory: "/srv/stacks/blog",
		root: "/srv/stacks/blog",
		reads: ["/var/lib/neo/stacks/s1"],
		files: ["/var/lib/neo/stacks/s1/frozen.json"],
		envFiles: ["/var/lib/neo/stacks/s1/stack.env"],
	};
	const base = {
		write: ["/srv/stacks/blog"],
		read: [
			"/var/lib/neo/stacks/s1",
			"/var/lib/neo/stacks/s1/frozen.json",
			"/var/lib/neo/stacks/s1/stack.env",
		],
		own: [
			"/var/lib/neo/stacks/s1",
			"/var/lib/neo/stacks/s1/frozen.json",
			"/var/lib/neo/stacks/s1/stack.env",
		],
	};

	const rig = () => {
		const { wall, asked } = fakeWall();
		const answer = JSON.stringify({ services: { web: {} } });
		const { exec } = fakeExec({ code: 0, stdout: answer });
		const spawn = fakeSpawn(0);
		const runner = createComposeRunner(
			createDockerCli(exec, spawn.spawn, { wall }),
		);
		return { runner, asked };
	};
	const onLine = () => {};

	test("every verb that runs Compose names the project's folders", async () => {
		const { runner, asked } = rig();
		await runner.config(project, { interpolate: true });
		await runner.mergedText(project);
		await runner.ps(project);
		await runner.down(project, { volumes: false, onLine });
		await runner.action(project, "stop", { onLine });
		await runner.pull(project, { onLine });
		await runner.up(project, {
			pull: "never",
			build: false,
			wait: false,
			waitTimeoutS: 1,
			onLine,
		});
		expect(
			asked.map((a) =>
				a.args.find((x) => /^(config|ps|down|stop|pull|up)$/.test(x)),
			),
		).toEqual(["config", "config", "ps", "down", "stop", "pull", "up"]);
		for (const call of asked.slice(0, 6)) expect(call.grant).toEqual(base);
		// `up` builds a missing image by itself, so it always has a temporary folder
		expect(asked[6]?.grant).toEqual({
			...base,
			make: [],
			list: [],
			temp: true,
		});
		expect(asked[6]?.tmp).toBe(true);
	});

	test("`up --build` adds what the build sections name", async () => {
		const { runner, asked } = rig();
		await runner.up(project, {
			pull: "never",
			build: true,
			wait: false,
			waitTimeoutS: 1,
			builds: {
				read: ["/srv/shared"],
				write: ["/srv/cache"],
				make: ["/srv/cache"],
				list: ["/srv/docker"],
			},
			onLine,
		});
		expect(asked[0]?.grant).toEqual({
			write: [...base.write, "/srv/cache"],
			read: [...base.read, "/srv/shared"],
			make: ["/srv/cache"],
			list: ["/srv/docker"],
			temp: true,
			build: "stack",
			own: base.own,
			// all of it has to be readable, or the build is not started
			must: ["/srv/shared", "/srv/cache"],
		});
	});

	test("what a build would find closed is asked without starting anything", async () => {
		const builds = {
			read: ["/srv/more"],
			write: [],
			make: [],
			list: [],
		};
		const off = createComposeRunner(
			createDockerCli(fakeExec().exec, noSpawn, {
				wall: fakeWall({ state: { on: false, why: "off" } }).wall,
			}),
		);
		expect(await off.closedBuildInput(project, builds)).toBeNull();
		const on = createComposeRunner(
			createDockerCli(fakeExec().exec, noSpawn, {
				wall: fakeWall({ denied: { path: "/srv/more" } }).wall,
			}),
		);
		expect((await on.closedBuildInput(project, builds))?.message).toContain(
			"The build tried to read /srv/more,",
		);
	});

	test("an `up` that may not build says so to Compose", async () => {
		const { wall, asked } = fakeWall();
		const runner = createComposeRunner(
			createDockerCli(fakeExec().exec, fakeSpawn(0).spawn, { wall }),
		);
		await runner.up(project, {
			pull: "never",
			build: false,
			noBuild: true,
			wait: false,
			waitTimeoutS: 1,
			onLine,
		});
		expect(asked[0]?.args).toContain("--no-build");
	});

	test("a pull with a login has the folder of that one call as its Docker settings", async () => {
		const { runner, asked } = rig();
		await runner.pull(project, {
			onLine,
			auth: [{ host: "registry.example.com", username: "u", password: "p" }],
		});
		expect(asked[0]?.env.DOCKER_CONFIG).toContain("neo-docker-");
		expect(JSON.stringify(asked[0]?.grant)).not.toContain(
			"/var/lib/neo/docker",
		);
		await runner.pull(project, { onLine });
		expect(asked[1]?.env.DOCKER_CONFIG).toBe("/var/lib/neo/docker");
	});

	test("inspect and the other docker calls are not limited", async () => {
		const { wall, asked } = fakeWall();
		const id = "a".repeat(64);
		const calls: string[] = [];
		const exec: HostExec = async (file, args) => {
			calls.push(`${file} ${args[0]}`);
			return {
				code: 0,
				stdout: args.includes("--quiet") ? `${id}\n` : "[]",
				stderr: "",
			};
		};
		await createComposeRunner(createDockerCli(exec, noSpawn, { wall })).ps(
			project,
		);
		expect(calls).toEqual(["setpriv --", "docker inspect"]);
		expect(asked).toHaveLength(1);
	});
});
