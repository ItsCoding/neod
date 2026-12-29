import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { HostExec, SpawnStream } from "../ports.js";
import { createRealDocker } from "./docker.js";

// The driver with a fake `docker`: what it asks for, with which arguments and environment.

interface Call {
	args: string[];
	env?: Record<string, string>;
	configFile?: string;
	configMode?: number;
	/** The program was started with a pipe on its standard input. */
	stdin?: boolean;
	/** What was written to that pipe. */
	stdinBytes?: Buffer[];
}

let scratch = "";
beforeEach(() => {
	scratch = mkdtempSync(join(tmpdir(), "neo-real-docker-"));
});
afterEach(() => {
	rmSync(scratch, { recursive: true, force: true });
});

function driver(
	answer: (args: string[]) => {
		code?: number;
		stdout?: string;
		stderr?: string;
	} = () => ({}),
	execDelayMs = 0,
	removeRetryMs?: number,
) {
	const calls: Call[] = [];
	/** The `exec` calls that have finished (they take `execDelayMs`). */
	const done: string[][] = [];
	const exec: HostExec = async (_file, args, opts) => {
		const call: Call = { args, ...(opts?.env ? { env: opts.env } : {}) };
		const dir = opts?.env?.DOCKER_CONFIG;
		if (dir && existsSync(join(dir, "config.json"))) {
			call.configFile = readFileSync(join(dir, "config.json"), "utf8");
			call.configMode = statSync(join(dir, "config.json")).mode & 0o777;
		}
		calls.push(call);
		const r = answer(args);
		if (execDelayMs > 0)
			await new Promise((resolve) => setTimeout(resolve, execDelayMs));
		done.push(args);
		return {
			code: r.code ?? 0,
			stdout: r.stdout ?? "",
			stderr: r.stderr ?? "",
		};
	};
	const streamed: Call[] = [];
	/** The indexes of the streamed clients that were killed. */
	const killed: number[] = [];
	const spawn: SpawnStream = (_file, args, opts) => {
		const call: Call = { args, ...(opts?.env ? { env: opts.env } : {}) };
		const dir = opts?.env?.DOCKER_CONFIG;
		if (dir && existsSync(join(dir, "config.json"))) {
			call.configFile = readFileSync(join(dir, "config.json"), "utf8");
			call.configMode = statSync(join(dir, "config.json")).mode & 0o777;
		}
		const index = streamed.push(call) - 1;
		const out = new PassThrough();
		const err = new PassThrough();
		const stdin = new PassThrough();
		call.stdin = opts?.stdin === true;
		call.stdinBytes = [];
		stdin.on("data", (chunk: Buffer) => call.stdinBytes?.push(chunk));
		let done: ((c: number | null) => void) | null = null;
		const r = answer(args);
		queueMicrotask(() => {
			if (r.stdout) out.write(r.stdout);
			if (r.stderr) err.write(r.stderr);
			out.end();
			err.end();
			done?.(r.code ?? 0);
		});
		return {
			stdout: out,
			stderr: err,
			...(opts?.stdin ? { stdin } : {}),
			kill() {
				killed.push(index);
			},
			onExit(cb) {
				done = cb;
			},
		};
	};
	return {
		docker: createRealDocker({
			exec,
			spawn,
			tmpDir: scratch,
			// these tests are about the plain docker lines; the limit on builds has its own test below
			wall: "off",
			...(removeRetryMs !== undefined ? { removeRetryMs } : {}),
		}),
		calls,
		streamed,
		killed,
		done,
	};
}

describe("hostile input is refused before docker runs", () => {
	test("ids, names, references, filters", async () => {
		const { docker, calls, streamed } = driver();
		for (const id of ["-rf", "a b", "$(x)", "", "a\nb", "x".repeat(70)]) {
			await expect(docker.container(id)).rejects.toMatchObject({
				code: "INVALID",
			});
			await expect(docker.containerAction(id, "stop")).rejects.toMatchObject({
				code: "INVALID",
			});
			await expect(docker.removeImage(id)).rejects.toMatchObject({
				code: "INVALID",
			});
			expect(() =>
				docker.logs([id], { tail: 1, follow: false }, () => {}),
			).toThrow();
		}
		await expect(docker.pullImage("-x", {})).rejects.toMatchObject({
			code: "INVALID",
		});
		await expect(docker.pullImage("a b", {})).rejects.toMatchObject({
			code: "INVALID",
		});
		await expect(
			docker.pullImage("local/hello:latest", {}),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(docker.removeVolume("-v")).rejects.toMatchObject({
			code: "INVALID",
		});
		await expect(docker.removeNetwork("a b")).rejects.toMatchObject({
			code: "INVALID",
		});
		await expect(docker.containers({ project: "A;b" })).rejects.toMatchObject({
			code: "INVALID",
		});
		await expect(
			docker.createNetwork({
				name: "ok",
				subnet: "1.2.3.4/24; rm",
				internal: false,
				labels: {},
			}),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			docker.createVolume({
				name: "ok",
				driver: "local",
				options: {},
				labels: { "a b": "x" },
			}),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(calls).toEqual([]);
		expect(streamed).toEqual([]);
	});
});

describe("arguments", () => {
	test("create volume and network are argv with -- before the name", async () => {
		const { docker, calls } = driver();
		await docker.createVolume({
			name: "neo-t-v",
			driver: "local",
			options: { type: "nfs", o: "addr=10.0.0.5,vers=3" },
			labels: { "dev.neo.managed": "1" },
		});
		await docker.createNetwork({
			name: "neo-proxy",
			subnet: "172.30.0.0/16",
			gateway: "172.30.0.1",
			internal: true,
			bridgeName: "neo-proxy",
			labels: { "dev.neo.managed": "1" },
		});
		expect(calls[0]?.args).toEqual([
			"volume",
			"create",
			"--driver",
			"local",
			"--opt",
			"type=nfs",
			"--opt",
			"o=addr=10.0.0.5,vers=3",
			"--label",
			"dev.neo.managed=1",
			"--",
			"neo-t-v",
		]);
		expect(calls[1]?.args).toEqual([
			"network",
			"create",
			"--driver",
			"bridge",
			"--internal",
			"--subnet",
			"172.30.0.0/16",
			"--gateway",
			"172.30.0.1",
			"--opt",
			"com.docker.network.bridge.name=neo-proxy",
			"--label",
			"dev.neo.managed=1",
			"--",
			"neo-proxy",
		]);
	});

	test("container actions", async () => {
		const { docker, calls } = driver();
		const id = "a".repeat(64);
		for (const a of ["start", "stop", "restart", "kill", "remove"] as const)
			await docker.containerAction(id, a);
		expect(calls.map((c) => c.args)).toEqual([
			["start", "--", id],
			["stop", "--", id],
			["restart", "--", id],
			["kill", "--", id],
			["rm", "--force", "--", id],
		]);
	});

	test("what happened to the containers of a project since then: it ends, and says what was started", async () => {
		const id = "a".repeat(64);
		const line = (Action: string) =>
			JSON.stringify({
				Type: "container",
				Action,
				Actor: { ID: id, Attributes: { name: "shop-db-1" } },
				timeNano: 1_700_000_000_500_000_000,
			});
		const { docker, calls } = driver(() => ({
			stdout: `${line("create")}\n${line("exec_start: true")}\n${line("start")}\n`,
		}));
		expect(await docker.containerEvents?.("shop", 1_700_000_000_123)).toEqual([
			{ action: "create", id },
			{ action: "exec_start", id },
			{ action: "start", id },
		]);
		const args = calls[0]?.args ?? [];
		expect(args.slice(0, 4)).toEqual([
			"events",
			"--since",
			"1700000000.123",
			"--until",
		]);
		expect(args).toContain("label=com.docker.compose.project=shop");
	});

	test("containers asks ps for ids with the project label and inspects them", async () => {
		const id = "b".repeat(64);
		const { docker, calls } = driver((args) =>
			args[0] === "ps" ? { stdout: `${id}\n` } : { stdout: "[]" },
		);
		await docker.containers({ project: "blog", all: true });
		expect(calls[0]?.args).toEqual([
			"ps",
			"--no-trunc",
			"--quiet",
			"--all",
			"--filter",
			"label=com.docker.compose.project=blog",
		]);
		expect(calls[1]?.args).toEqual([
			"inspect",
			"--type",
			"container",
			"--",
			id,
		]);
	});
});

describe("one container that cannot be inspected", () => {
	const silence = () =>
		Object.assign(new Error("docker did not finish in time"), {
			code: "UNAVAILABLE",
		});
	const good = "a".repeat(64);
	const hung = "b".repeat(64);
	const inspected = (id: string) => ({
		Id: id,
		Name: "/web",
		State: { Status: "running", Running: true },
		Config: { Image: "nginx:1.29", Labels: {} },
	});
	/** `docker inspect` of anything with `hung` in it does not end in time. */
	const daemon = () =>
		driver((args) => {
			if (args[0] === "inspect") {
				if (args.includes(hung)) throw silence();
				return { stdout: JSON.stringify(args.slice(4).map(inspected)) };
			}
			if (args.includes("--quiet")) return { stdout: `${good}\n${hung}\n` };
			return {
				stdout: `${hung}\tshop-db-1\trunning\tpostgres:17\tshop\tdb\tshop\n`,
			};
		});

	test("fails the list, for a caller that has to know every container", async () => {
		const { docker } = daemon();
		await expect(docker.containers({ all: true })).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
	});

	test("is filled in from `docker ps` for a caller that only shows the list", async () => {
		const { docker, calls } = daemon();
		const list = await docker.containers({ all: true, partial: true });
		expect(list.map((c) => c.name)).toEqual(["web", "shop-db-1"]);
		expect(list[1]).toMatchObject({
			id: hung,
			state: "running",
			image: "postgres:17",
			project: "shop",
			service: "db",
			labels: { "dev.neo.stack": "shop" },
			health: null,
			ports: [],
		});
		// what is not known stays unsaid: without mounts and privileges it is judged as risky
		expect(list[1]?.mounts).toBeUndefined();
		expect(list[1]?.security).toBeUndefined();
		expect(calls.at(-1)?.args).toContain(`id=${hung}`);
	});
});

describe("info", () => {
	test("reads the versions and the firewall backend", async () => {
		const info = readFileSync(
			new URL("../../test/fixtures/docker/info.json", import.meta.url),
			"utf8",
		);
		const { docker } = driver((args) =>
			args[0] === "compose" ? { stdout: "5.7.0\n" } : { stdout: info },
		);
		expect(await docker.info()).toEqual({
			serverVersion: "29.9.3",
			composeVersion: "5.7.0",
			firewallBackend: "iptables",
			rootDir: "/var/lib/docker",
			storageDriver: "overlayfs",
			available: true,
		});
	});

	test("an unreachable daemon is available: false, not a throw", async () => {
		const { docker } = driver((args) =>
			args[0] === "compose"
				? { stdout: "5.7.0\n" }
				: { code: 1, stderr: "Cannot connect to the Docker daemon" },
		);
		expect(await docker.info()).toMatchObject({
			available: false,
			composeVersion: "5.7.0",
		});
	});
});

describe("registry credentials (D4)", () => {
	test("a pull with auth uses a private DOCKER_CONFIG that is gone afterwards; the password is nowhere on argv", async () => {
		const { docker, streamed, calls } = driver((args) =>
			args[0] === "pull"
				? { stdout: `Digest: sha256:${"c".repeat(64)}\nStatus: ok\n` }
				: {},
		);
		const r = await docker.pullImage("localhost:5001/neo-test/web:1", {
			auth: {
				host: "localhost:5001",
				username: "neo-t",
				password: "s3cr3t-pass",
			},
		});
		expect(r.digest).toBe(`sha256:${"c".repeat(64)}`);
		const call = streamed[0];
		expect(call?.args).toEqual(["pull", "--", "localhost:5001/neo-test/web:1"]);
		const dir = call?.env?.DOCKER_CONFIG ?? "";
		expect(dir.startsWith(scratch)).toBe(true);
		expect(dir).not.toBe("/var/lib/neo/docker");
		expect(call?.configMode).toBe(0o600);
		const parsed = JSON.parse(call?.configFile ?? "{}");
		expect(
			Buffer.from(parsed.auths["localhost:5001"].auth, "base64").toString(),
		).toBe("neo-t:s3cr3t-pass");
		for (const c of [...streamed, ...calls])
			expect(JSON.stringify(c.args)).not.toContain("s3cr3t-pass");
		expect(existsSync(dir)).toBe(false);
		expect(readdirSync(scratch)).toEqual([]);
	});

	test("the directory is removed when the pull fails, and the error is mapped", async () => {
		const { docker } = driver(() => ({
			code: 1,
			stderr:
				"Error response from daemon: unauthorized: authentication required",
		}));
		await expect(
			docker.pullImage("localhost:5001/neo-test/web:1", {
				auth: { host: "localhost:5001", username: "u", password: "wrong" },
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(readdirSync(scratch)).toEqual([]);
	});

	test("a pull without auth uses the default config directory", async () => {
		const { docker, streamed } = driver(() => ({
			stdout: `Digest: sha256:${"d".repeat(64)}\n`,
		}));
		await docker.pullImage("busybox:1.37", {});
		expect(streamed[0]?.env?.DOCKER_CONFIG).toBe("/var/lib/neo/docker");
	});

	test("Docker Hub credentials are stored under the legacy index key", async () => {
		const { docker, streamed } = driver(() => ({
			stdout: `Digest: sha256:${"e".repeat(64)}\n`,
		}));
		await docker.pullImage("acme/private:1", {
			auth: { host: "docker.io", username: "u", password: "p" },
		});
		expect(
			Object.keys(JSON.parse(streamed[0]?.configFile ?? "{}").auths),
		).toEqual(["https://index.docker.io/v1/"]);
	});
});

describe("runOnceStream", () => {
	const stream = {
		image: "restic/restic:0.18.1",
		args: ["dump", "--archive", "zip", "abcd1234", "/data/x"],
		mounts: [
			{
				source: "/mnt/neo/nas/repo",
				target: "/repo",
				readOnly: true,
				type: "bind" as const,
			},
		],
		envFile: "/var/lib/neo/job/restic.env",
		network: "none" as const,
		labels: { "dev.neo.backup": "1" },
		name: "neo-restic-0123456789ab",
	};

	test("the same argv as runOnce, stdout as a stream, the name required", async () => {
		const { docker, streamed } = driver((args) =>
			args.includes("dump") ? { stdout: "PK-bytes" } : {},
		);
		const child = docker.runOnceStream(stream);
		let text = "";
		for await (const chunk of child.stdout) text += String(chunk);
		expect(text).toBe("PK-bytes");
		expect(streamed[0]?.args).toEqual([
			"run",
			"--rm",
			"--name",
			"neo-restic-0123456789ab",
			"--network",
			"none",
			"--label",
			"dev.neo.backup=1",
			"--env-file",
			"/var/lib/neo/job/restic.env",
			"--mount",
			"type=bind,source=/mnt/neo/nas/repo,target=/repo,readonly",
			"restic/restic:0.18.1",
			"dump",
			"--archive",
			"zip",
			"abcd1234",
			"/data/x",
		]);
		const noName = { ...stream } as Partial<typeof stream>;
		delete noName.name;
		expect(() => docker.runOnceStream(noName as typeof stream)).toThrowError(
			/needs a name/,
		);
	});

	test("with stdin the container gets -i and the child's stdin is exposed; without it, neither", async () => {
		const { docker, streamed } = driver();
		const plain = docker.runOnceStream(stream);
		expect(plain.stdin).toBeUndefined();
		expect(streamed[0]?.args).not.toContain("-i");
		expect(streamed[0]?.stdin).toBe(false);
		const piped = docker.runOnceStream({ ...stream, stdin: true });
		expect(streamed[1]?.args.slice(0, 3)).toEqual(["run", "-i", "--rm"]);
		expect(streamed[1]?.stdin).toBe(true);
		expect(piped.stdin).toBeDefined();
		piped.stdin?.write("abc");
		piped.stdin?.end();
		await new Promise((r) => setTimeout(r, 10));
		expect(Buffer.concat(streamed[1]?.stdinBytes ?? []).toString()).toBe("abc");
	});

	test("a bad image, user, name or mount is refused before docker runs", () => {
		const { docker, streamed } = driver();
		for (const bad of [
			{ image: "-x" },
			{ user: "root; id" },
			{ name: "-x; rm" },
			{ entrypoint: "sh -c x" },
			{
				mounts: [
					{
						source: "rel",
						target: "/x",
						readOnly: true,
						type: "bind" as const,
					},
				],
			},
		])
			expect(() => docker.runOnceStream({ ...stream, ...bad })).toThrow();
		expect(streamed).toEqual([]);
	});

	// a writer holds restic's lock on the repository: it gets SIGTERM and the time to drop it
	test("killing one that is fed stops the container first, and ends the client only then", async () => {
		const name = "neo-restic-0123456789ab";
		const { docker, calls, killed } = driver(() => ({}), 30);
		const child = docker.runOnceStream({ ...stream, stdin: true });
		child.kill();
		child.kill();
		expect(calls.map((c) => c.args)).toEqual([["stop", "-t", "15", name]]);
		// a client that goes would close the container's input under restic
		expect(killed).toEqual([]);
		await new Promise((r) => setTimeout(r, 80));
		expect(killed).toEqual([0]);
		expect(calls.map((c) => c.args)[1]).toEqual(["rm", "-f", name]);
	});

	test("killing it removes the container by its name", async () => {
		const { docker, calls } = driver();
		const child = docker.runOnceStream(stream);
		child.kill();
		await new Promise((r) => setTimeout(r, 20));
		expect(calls.map((c) => c.args)).toContainEqual([
			"rm",
			"-f",
			"neo-restic-0123456789ab",
		]);
	});
});

describe("runOnce", () => {
	test("argv without values, secrets in the child environment only", async () => {
		const { docker, streamed } = driver();
		const r = await docker.runOnce({
			image: "restic/restic:0.18.1",
			args: ["backup", "--json", "/data"],
			mounts: [
				{
					source: "neo-t_data",
					target: "/data",
					readOnly: true,
					type: "volume",
				},
				{
					source: "/srv/stacks/x",
					target: "/stack",
					readOnly: false,
					type: "bind",
				},
			],
			env: { RESTIC_PASSWORD: "hunter2-secret" },
			envFile: "/var/lib/neo/stacks/s1/run.env",
			user: "1000:1000",
			network: "none",
			labels: { "dev.neo.managed": "1" },
			onLine: () => {},
		});
		expect(r).toEqual({ code: 0 });
		const call = streamed[0];
		expect(call?.args).toEqual([
			"run",
			"--rm",
			"--network",
			"none",
			"--label",
			"dev.neo.managed=1",
			"--user",
			"1000:1000",
			"--env-file",
			"/var/lib/neo/stacks/s1/run.env",
			"--env",
			"RESTIC_PASSWORD",
			"--mount",
			"type=volume,source=neo-t_data,target=/data,readonly",
			"--mount",
			"type=bind,source=/srv/stacks/x,target=/stack",
			"restic/restic:0.18.1",
			"backup",
			"--json",
			"/data",
		]);
		expect(JSON.stringify(call?.args)).not.toContain("hunter2");
		expect(call?.env?.RESTIC_PASSWORD).toBe("hunter2-secret");
		expect(Object.keys(call?.env ?? {}).sort()).toEqual([
			"BUILDX_GIT_INFO",
			"BUILDX_GIT_LABELS",
			"DOCKER_CONFIG",
			"GIT_CONFIG_GLOBAL",
			"GIT_CONFIG_NOSYSTEM",
			"GIT_DIR",
			"HOME",
			"LANG",
			"PATH",
			"RESTIC_PASSWORD",
		]);
	});

	test("a device, extra groups and a CPU weight become flags before the image; bad values throw before anything runs", async () => {
		const { docker, streamed } = driver();
		const base = {
			image: "restic/restic:0.18.1",
			args: ["x"],
			mounts: [],
			network: "none" as const,
			labels: {},
			onLine: () => {},
		};
		await docker.runOnce({
			...base,
			devices: ["/dev/dri/renderD128"],
			groupAdd: ["992"],
			cpuShares: 256,
		});
		const args = streamed[0]?.args ?? [];
		const at = args.indexOf("--device");
		expect(args.slice(at, at + 6)).toEqual([
			"--device",
			"/dev/dri/renderD128:/dev/dri/renderD128",
			"--group-add",
			"992",
			"--cpu-shares",
			"256",
		]);
		expect(at).toBeLessThan(args.indexOf("restic/restic:0.18.1"));
		for (const bad of [
			{ devices: ["dev/dri/renderD128"] },
			{ devices: ["/etc/passwd"] },
			{ devices: ["/dev/../etc/passwd"] },
			{ devices: ["/dev/dri/x,y"] },
			{ groupAdd: ["video"] },
			{ groupAdd: ["-1"] },
			{ cpuShares: 1 },
			{ cpuShares: 262145 },
			{ cpuShares: 2.5 },
		])
			await expect(docker.runOnce({ ...base, ...bad })).rejects.toMatchObject({
				code: "INVALID",
			});
		expect(streamed).toHaveLength(1);
	});

	test("an entrypoint replaces the image's and is validated", async () => {
		const { docker, streamed } = driver();
		const base = {
			image: "restic/restic:0.18.1",
			args: ["-c", "true"],
			mounts: [],
			network: "none" as const,
			labels: {},
			onLine: () => {},
		};
		await docker.runOnce({ ...base, entrypoint: "sh" });
		const args = streamed[0]?.args ?? [];
		expect(
			args.slice(
				args.indexOf("--entrypoint"),
				args.indexOf("--entrypoint") + 2,
			),
		).toEqual(["--entrypoint", "sh"]);
		expect(args.indexOf("--entrypoint")).toBeLessThan(
			args.indexOf("restic/restic:0.18.1"),
		);
		// an absolute path is a valid entrypoint (the TV-versions jobs run /usr/lib/jellyfin-ffmpeg/ffmpeg)
		await docker.runOnce({
			...base,
			entrypoint: "/usr/lib/jellyfin-ffmpeg/ffmpeg",
		});
		expect(streamed[1]?.args).toContain("/usr/lib/jellyfin-ffmpeg/ffmpeg");
		for (const bad of ["//bin/sh", "/", "/-x", "/bin/sh x"])
			await expect(
				docker.runOnce({ ...base, entrypoint: bad }),
			).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			docker.runOnce({ ...base, entrypoint: "sh -c x" }),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			docker.runOnce({ ...base, entrypoint: "-x" }),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(streamed).toHaveLength(2);
	});

	test("the exit code of the program is the result; docker's own 125 is an error", async () => {
		const spec = {
			image: "busybox:1.37",
			args: ["false"],
			mounts: [],
			network: "none" as const,
			labels: {},
			onLine: () => {},
		};
		expect((await driver(() => ({ code: 3 })).docker.runOnce(spec)).code).toBe(
			3,
		);
		await expect(
			driver(() => ({
				code: 125,
				stderr: "Error response from daemon: No such image: x",
			})).docker.runOnce(spec),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	test("a named run whose container was not there yet at the stop and the first rm -f (killed while it was starting) is removed once more after a pause, and the error waits for that, also in a job process (review 7, N2-m1)", async () => {
		const name = "neo-restic-0123456789ab";
		let rms = 0;
		const gone = {
			code: 1,
			stderr: `Error response from daemon: No such container: ${name}`,
		};
		const { docker, done } = driver(
			(args) =>
				args[0] === "stop" || (args[0] === "rm" && rms++ === 0) ? gone : {},
			0,
			20,
		);
		const ctl = new AbortController();
		ctl.abort();
		await expect(
			docker.runOnce({
				image: "restic/restic:0.18.1",
				args: ["forget", "x"],
				mounts: [],
				network: "none",
				labels: {},
				onLine: () => {},
				name,
				signal: ctl.signal,
			}),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		// both removals are over when the caller hears of the abort: nothing is left to a timer a job's exit would drop
		expect(done).toEqual([
			["stop", "-t", "15", name],
			["rm", "-f", name],
			["rm", "-f", name],
		]);
	});

	test("a docker client that does not return after the abort (restic ignores SIGTERM) is reaped by a timer: stop, then rm -f, once, and the error comes after (review 7, N2-m2)", async () => {
		const name = "neo-restic-0123456789ab";
		const calls: string[][] = [];
		const exits: Array<(c: number | null) => void> = [];
		const exec: HostExec = async (_file, args) => {
			calls.push(args);
			// the container dies: the docker client returns
			for (const exit of exits.splice(0)) exit(137);
			return { code: 0, stdout: "", stderr: "" };
		};
		const spawn: SpawnStream = () => ({
			stdout: new PassThrough(),
			stderr: new PassThrough(),
			kill() {},
			onExit(cb) {
				exits.push(cb);
			},
		});
		const docker = createRealDocker({
			exec,
			spawn,
			tmpDir: scratch,
			removeRetryMs: 5,
			reapAfterMs: 30,
		});
		const ctl = new AbortController();
		const run = docker.runOnce({
			image: "restic/restic:0.18.1",
			args: ["forget", "x"],
			mounts: [],
			network: "none",
			labels: {},
			onLine: () => {},
			name,
			signal: ctl.signal,
		});
		const settled = run.then(
			() => "ok",
			() => "cancelled",
		);
		ctl.abort();
		// nothing yet: the client is still "running"
		await new Promise((r) => setTimeout(r, 10));
		expect(calls).toEqual([]);
		expect(await settled).toBe("cancelled");
		// the timer ran the stop and the removal once; the catch path did not repeat them
		expect(calls).toEqual([
			["stop", "-t", "15", name],
			["rm", "-f", name],
		]);
	});

	test("a run that asks for a longer grace has its container stopped with that grace, and the stop call may take as long", async () => {
		const name = "neo-takeout-job1";
		const calls: { args: string[]; timeoutMs?: number }[] = [];
		const exits: Array<(c: number | null) => void> = [];
		const exec: HostExec = async (_file, args, opts) => {
			calls.push({
				args,
				...(opts?.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
			});
			for (const exit of exits.splice(0)) exit(137);
			return { code: 0, stdout: "", stderr: "" };
		};
		const spawn: SpawnStream = () => ({
			stdout: new PassThrough(),
			stderr: new PassThrough(),
			kill() {},
			onExit(cb) {
				exits.push(cb);
			},
		});
		const docker = createRealDocker({
			exec,
			spawn,
			tmpDir: scratch,
			removeRetryMs: 5,
			reapAfterMs: 30,
		});
		const ctl = new AbortController();
		const run = docker.runOnce({
			image: "local/neo-takeout:0123456789ab",
			args: [],
			mounts: [],
			network: "none",
			labels: {},
			onLine: () => {},
			name,
			signal: ctl.signal,
			stopGraceSec: 120,
		});
		const settled = run.then(
			() => "ok",
			() => "cancelled",
		);
		ctl.abort();
		expect(await settled).toBe("cancelled");
		expect(calls.map((c) => c.args)).toEqual([
			["stop", "-t", "120", name],
			["rm", "-f", name],
		]);
		expect(calls[0]?.timeoutMs).toBe(150_000);
	});

	test("a run that ends by itself leaves no timer that reaps later", async () => {
		const { docker, calls } = driver(undefined, 0, undefined);
		const slowDocker = createRealDocker({
			exec: async (_f, args) => {
				calls.push({ args });
				return { code: 0, stdout: "", stderr: "" };
			},
			spawn: (_f, _a) => {
				const out = new PassThrough();
				const err = new PassThrough();
				queueMicrotask(() => {
					out.end();
					err.end();
				});
				return {
					stdout: out,
					stderr: err,
					kill() {},
					onExit(cb) {
						queueMicrotask(() => cb(0));
					},
				};
			},
			tmpDir: scratch,
			reapAfterMs: 20,
		});
		const ctl = new AbortController();
		await slowDocker.runOnce({
			image: "restic/restic:0.18.1",
			args: ["snapshots"],
			mounts: [],
			network: "none",
			labels: {},
			onLine: () => {},
			name: "neo-restic-0123456789ab",
			signal: ctl.signal,
		});
		ctl.abort();
		await new Promise((r) => setTimeout(r, 60));
		expect(calls).toEqual([]);
		expect(docker).toBeDefined();
	});

	test("a named run that is aborted or times out has its container removed by name before the error comes", async () => {
		const { docker, calls, streamed } = driver();
		const base = {
			image: "restic/restic:0.18.1",
			args: ["forget", "x"],
			mounts: [],
			network: "none" as const,
			labels: {},
			onLine: () => {},
			name: "neo-restic-0123456789ab",
		};
		const ctl = new AbortController();
		ctl.abort();
		await expect(
			docker.runOnce({ ...base, signal: ctl.signal }),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		const args = streamed[0]?.args ?? [];
		expect(args.at(args.indexOf("--name") + 1)).toBe("neo-restic-0123456789ab");
		// stop first (restic gets its SIGTERM and 15 s to drop its repository lock), then the removal; a container that existed is not tried twice
		expect(calls.map((c) => c.args)).toEqual([
			["stop", "-t", "15", "neo-restic-0123456789ab"],
			["rm", "-f", "neo-restic-0123456789ab"],
		]);
		// the error comes when the container is gone: a job removes the folder the container reads right after
		const slow = driver(() => ({}), 30);
		await expect(
			slow.docker.runOnce({ ...base, signal: ctl.signal }),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(slow.done).toEqual([
			["stop", "-t", "15", "neo-restic-0123456789ab"],
			["rm", "-f", "neo-restic-0123456789ab"],
		]);
		// a run that finishes by itself removes nothing (--rm does it)
		const ok = driver();
		await ok.docker.runOnce(base);
		expect(ok.calls).toEqual([]);
		// the name is checked
		await expect(
			docker.runOnce({ ...base, name: "-x; rm" }),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("a bind path with a comma, a quote or an equals sign is quoted for --mount's CSV parser", async () => {
		const { docker, streamed } = driver();
		const base = {
			image: "busybox:1.37",
			args: [],
			network: "none" as const,
			labels: {},
			onLine: () => {},
		};
		const bind = (source: string, readOnly = false) => ({
			source,
			target: "/work",
			readOnly,
			type: "bind" as const,
		});
		await docker.runOnce({
			...base,
			mounts: [
				bind("/nas/Lock, Stock and Two Smoking Barrels (1998)"),
				bind('/nas/The "Quoted", Film', true),
				bind("/nas/a=b"),
			],
		});
		const mounts = (streamed[0]?.args ?? []).filter(
			(_, i, a) => a[i - 1] === "--mount",
		);
		expect(mounts).toEqual([
			'type=bind,"source=/nas/Lock, Stock and Two Smoking Barrels (1998)",target=/work',
			'type=bind,"source=/nas/The ""Quoted"", Film",target=/work,readonly',
			"type=bind,source=/nas/a=b,target=/work",
		]);
	});

	test("hostile mounts, users and env names are refused", async () => {
		const { docker, streamed } = driver();
		const base = {
			image: "busybox:1.37",
			args: [],
			mounts: [],
			network: "none" as const,
			labels: {},
			onLine: () => {},
		};
		for (const source of ["/a\nb", "/a\rb", "/a\0b"])
			await expect(
				docker.runOnce({
					...base,
					mounts: [{ source, target: "/x", readOnly: false, type: "bind" }],
				}),
			).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			docker.runOnce({
				...base,
				mounts: [
					{ source: "rel", target: "/x", readOnly: false, type: "bind" },
				],
			}),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			docker.runOnce({ ...base, user: "root; id" }),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			docker.runOnce({ ...base, env: { NEO_PORT: "1" } }),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			docker.runOnce({ ...base, env: { PATH: "/x" } }),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			docker.runOnce({ ...base, image: "-x" }),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(streamed).toEqual([]);
	});
});

interface Img {
	id: string;
	tags: string[];
	size: number;
	labels?: Record<string, string>;
}
/** A small Docker: the images it lists change as `image rm` removes names, an image goes with its last name. */
function daemonOf(
	start: Img[],
	opts: { usedBy?: string[]; stays?: string[]; hidesNameless?: boolean } = {},
) {
	const images = start.map((i) => ({ ...i, tags: [...i.tags] }));
	const answer = (args: string[]) => {
		if (args[0] === "ps")
			return {
				stdout: (opts.usedBy ?? []).map((_, n) => `ctr${n}\n`).join(""),
			};
		if (args[0] === "inspect")
			return {
				stdout: JSON.stringify(
					(opts.usedBy ?? []).map((image, n) => ({
						Id: `ctr${n}`,
						Name: `/ctr${n}`,
						Image: image,
						Config: { Image: "x", Labels: {} },
						State: { Status: "exited" },
					})),
				),
			};
		if (args[0] === "image" && args[1] === "ls") {
			// the containerd image store lists a nameless image only when it is asked for by the dangling filter
			const asked = args.includes("dangling=true");
			return {
				stdout: images
					.filter((i) => !opts.hidesNameless || i.tags.length > 0 || asked)
					.map((i) => `${i.id}\n`)
					.join(""),
			};
		}
		if (args[0] === "image" && args[1] === "inspect")
			return {
				stdout: JSON.stringify(
					images
						.filter((i) => args.slice(args.indexOf("--") + 1).includes(i.id))
						.map((i) => ({
							Id: i.id,
							RepoTags: i.tags,
							Size: i.size,
							Config: { Labels: i.labels ?? {} },
						})),
				),
			};
		if (args[0] === "image" && args[1] === "rm") {
			const ref = args[3];
			const image = images.find(
				(i) => i.id === ref || i.tags.includes(ref ?? ""),
			);
			if (!image) return { code: 1, stderr: "No such image" };
			if (image.tags.includes(ref ?? ""))
				image.tags = image.tags.filter((t) => t !== ref);
			// the last name takes the image, unless another image builds on it
			if (image.tags.length === 0 && !opts.stays?.includes(image.id))
				images.splice(images.indexOf(image), 1);
		}
		return { stdout: "" };
	};
	return { images, answer };
}
const tagsOf = (rm: Call[]) => rm.map((c) => c.args[3]);

describe("pruneImages with images to keep", () => {
	const id = (c: string) => `sha256:${c.repeat(64)}`;
	test("removes the nameless images one by one, except the kept and the labelled ones", async () => {
		const { answer } = daemonOf([
			{ id: id("a"), tags: [], size: 10 },
			{ id: id("b"), tags: [], size: 20 },
			{
				id: id("c"),
				tags: [],
				size: 40,
				labels: { "neo.icloud.tag": "0123456789ab" },
			},
			{ id: id("d"), tags: ["web:1"], size: 80 },
		]);
		const { docker, calls } = driver(answer);
		const out = await docker.pruneImages({ all: false, keep: [id("a")] });
		expect(out).toEqual({ reclaimedBytes: 20, removed: [id("b")] });
		expect(tagsOf(calls.filter((c) => c.args[1] === "rm"))).toEqual([id("b")]);
		expect(calls.some((c) => c.args[1] === "prune")).toBe(false);
	});

	// the first version passed one `label!=` filter per worker label to `docker image prune`: Docker's classic store ANDs them, so an
	// image with only one of the labels was a candidate again (every iCloud image, every Takeout image) whenever `keep` was empty
	test.each([false, true])(
		"with nothing to keep (all: %s), an image that has only one worker label, or both, is never removed, and `docker image prune` is not used",
		async (all) => {
			const { answer } = daemonOf([
				{ id: id("a"), tags: [], size: 10 },
				{
					id: id("b"),
					tags: [],
					size: 20,
					labels: { "neo.icloud.tag": "0123456789ab" },
				},
				{
					id: id("c"),
					tags: ["local/neo-takeout:0123456789ab"],
					size: 40,
					labels: { "neo.takeout.tag": "0123456789ab" },
				},
				{
					id: id("e"),
					tags: [],
					size: 5,
					labels: {
						"neo.icloud.tag": "0123456789ab",
						"neo.takeout.tag": "0123456789ab",
					},
				},
			]);
			const { docker, calls } = driver(answer);
			const out = await docker.pruneImages({ all });
			expect(out.removed).toEqual([id("a")]);
			expect(calls.some((c) => c.args[1] === "prune")).toBe(false);
			expect(tagsOf(calls.filter((c) => c.args[1] === "rm"))).toEqual([
				id("a"),
			]);
		},
	);

	test("finds the nameless images on a Docker whose plain image list leaves them out (containerd image store)", async () => {
		const { answer } = daemonOf(
			[
				{ id: id("a"), tags: [], size: 10 },
				{ id: id("d"), tags: ["web:1"], size: 80 },
			],
			{ hidesNameless: true },
		);
		const { docker, calls } = driver(answer);
		const out = await docker.pruneImages({ all: false });
		expect(out).toEqual({ reclaimedBytes: 10, removed: [id("a")] });
		expect(tagsOf(calls.filter((c) => c.args[1] === "rm"))).toEqual([id("a")]);
	});

	test("all: true takes the named ones too, by name", async () => {
		const { answer } = daemonOf([
			{ id: id("a"), tags: [], size: 10 },
			{ id: id("b"), tags: [], size: 20 },
			{ id: id("d"), tags: ["web:1"], size: 80 },
		]);
		const { docker, calls } = driver(answer);
		const out = await docker.pruneImages({ all: true, keep: [id("a")] });
		expect(out.removed).toEqual([id("b"), id("d")]);
		expect(tagsOf(calls.filter((c) => c.args[1] === "rm"))).toEqual([
			id("b"),
			"web:1",
		]);
	});

	// Docker refuses only the last name of an image in use; its own prune skips such an image altogether, and so does this
	test("an image that a container uses keeps every name, also with all: true; an unused one with two names goes", async () => {
		const { images, answer } = daemonOf(
			[
				{ id: id("a"), tags: ["keep:1"], size: 10 },
				{ id: id("b"), tags: ["web:1", "web:latest"], size: 20 },
				{ id: id("d"), tags: ["old:1", "old:2"], size: 80 },
			],
			{ usedBy: [id("b")] },
		);
		const { docker, calls } = driver(answer);
		const out = await docker.pruneImages({ all: true, keep: [id("a")] });
		expect(out).toEqual({ reclaimedBytes: 80, removed: [id("d")] });
		expect(tagsOf(calls.filter((c) => c.args[1] === "rm"))).toEqual([
			"old:1",
			"old:2",
		]);
		expect(images.find((i) => i.id === id("b"))?.tags).toEqual([
			"web:1",
			"web:latest",
		]);
	});

	test("an image that is still there after its names went (a parent of another image) is not counted", async () => {
		const { answer } = daemonOf(
			[
				{ id: id("b"), tags: ["base:1"], size: 20 },
				{ id: id("d"), tags: ["old:1"], size: 80 },
			],
			{ stays: [id("b")] },
		);
		const { docker } = driver(answer);
		const out = await docker.pruneImages({ all: true, keep: [id("a")] });
		expect(out).toEqual({ reclaimedBytes: 80, removed: [id("d")] });
	});
});

describe("pruneImages with a list of what to remove", () => {
	const id = (c: string) => `sha256:${c.repeat(64)}`;
	const images = () => [
		{ id: id("a"), tags: [], size: 10 },
		{ id: id("b"), tags: ["web:1"], size: 20 },
		{
			id: id("c"),
			tags: [],
			size: 40,
			labels: { "neo.icloud.tag": "0123456789ab" },
		},
	];

	test("removes the listed ones only, and never a labelled one", async () => {
		const { answer } = daemonOf(images());
		const { docker } = driver(answer);
		const out = await docker.pruneImages({
			all: true,
			only: [id("b"), id("c")],
		});
		expect(out).toEqual({ reclaimedBytes: 20, removed: [id("b")] });
	});

	test("an empty list removes nothing", async () => {
		const { answer } = daemonOf(images());
		const { docker, calls } = driver(answer);
		const out = await docker.pruneImages({ all: true, only: [] });
		expect(out).toEqual({ reclaimedBytes: 0, removed: [] });
		expect(calls.some((c) => c.args[1] === "rm")).toBe(false);
	});
});

describe("readVolume", () => {
	const spec = {
		image: `restic/restic@sha256:${"b".repeat(64)}`,
		volume: "app_data",
		op: "list" as const,
		path: "/",
		maxEntries: 10,
	};

	test("removeLabelled removes the media containers by label and refuses another label", async () => {
		const id = "c".repeat(64);
		const { docker, calls } = driver((args) =>
			args[0] === "ps" ? { stdout: `${id}\n` } : {},
		);
		expect(await docker.removeLabelled("dev.neo.media=1")).toBe(1);
		expect(calls[0]?.args).toEqual([
			"ps",
			"-aq",
			"--no-trunc",
			"--filter",
			"label=dev.neo.media=1",
		]);
		expect(calls[1]?.args).toEqual(["rm", "-f", id]);
		await expect(
			docker.removeLabelled("dev.neo.other=1" as "dev.neo.media=1"),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("removeLabelled with a job id lists only that job's containers (two filters), and refuses a odd id", async () => {
		const id = "d".repeat(64);
		const { docker, calls } = driver((args) =>
			args[0] === "ps" ? { stdout: `${id}\n` } : {},
		);
		expect(await docker.removeLabelled("dev.neo.media=1", "job-abc_1")).toBe(1);
		expect(calls[0]?.args).toEqual([
			"ps",
			"-aq",
			"--no-trunc",
			"--filter",
			"label=dev.neo.media=1",
			"--filter",
			"label=dev.neo.job=job-abc_1",
		]);
		expect(calls[1]?.args).toEqual(["rm", "-f", id]);
		await expect(
			docker.removeLabelled("dev.neo.media=1", "x y"),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(calls).toHaveLength(2);
	});

	test("removeVolumeReaders removes the leftovers found by label, by id, and does nothing when there are none", async () => {
		const id = "a".repeat(64);
		const { docker, calls } = driver((args) =>
			args[0] === "ps" ? { stdout: `${id}\n${"b".repeat(64)}\n` } : {},
		);
		expect(await docker.removeVolumeReaders()).toBe(2);
		expect(calls[0]?.args).toEqual([
			"ps",
			"-aq",
			"--no-trunc",
			"--filter",
			"label=dev.neo.volume-browser=1",
		]);
		expect(calls[1]?.args).toEqual(["rm", "-f", id, "b".repeat(64)]);
		const none = driver();
		expect(await none.docker.removeVolumeReaders()).toBe(0);
		expect(none.calls).toHaveLength(1);
		// an output that is not an id is refused before docker is asked to remove it
		const odd = driver(() => ({ stdout: "--force\n" }));
		await expect(odd.docker.removeVolumeReaders()).rejects.toThrow();
		expect(odd.calls).toHaveLength(1);
	});

	test("starts one docker run with the checked argv, in the docker environment, and refuses bad input before docker runs", async () => {
		const { docker, streamed } = driver();
		docker.readVolume(spec);
		expect(streamed).toHaveLength(1);
		const args = streamed[0]?.args ?? [];
		expect(args.slice(0, 2)).toEqual(["run", "--rm"]);
		expect(args).toContain(
			"type=volume,source=app_data,target=/v,readonly,volume-nocopy",
		);
		expect(args.at(-3)).toBe("list");
		expect(args.at(-2)).toBe("/v");
		expect(args.at(args.indexOf("--name") + 1)).toMatch(
			/^neo-volread-[0-9a-f]{12}$/,
		);
		expect(streamed[0]?.env).toBeDefined();
		expect(() =>
			docker.readVolume({ ...spec, volume: "a,target=/" }),
		).toThrow();
		expect(() => docker.readVolume({ ...spec, path: "/../x" })).toThrow();
		expect(streamed).toHaveLength(1);
	});

	test("kill removes the container by name, now and once more after a moment", async () => {
		const { docker, calls } = driver();
		const child = docker.readVolume(spec);
		child.kill();
		await new Promise((resolve) => setTimeout(resolve, 10));
		const removes = calls.filter((c) => c.args[0] === "rm");
		expect(removes).toHaveLength(1);
		expect(removes[0]?.args.slice(0, 2)).toEqual(["rm", "-f"]);
		expect(removes[0]?.args[2]).toMatch(/^neo-volread-/);
	});

	// `docker run` passes SIGTERM on and stays until its output is written: unread output would keep the client for ever
	test("a killed reader whose output nobody reads has it closed after a moment", async () => {
		const image = `restic/restic@sha256:${"b".repeat(64)}`;
		vi.useFakeTimers();
		try {
			const { docker } = driver();
			const readers = [
				docker.readVolume(spec),
				docker.runOnceStream({
					image,
					args: ["dump"],
					mounts: [],
					network: "none",
					labels: {},
					name: "neo-restic-0123456789ab",
				}),
			];
			for (const child of readers) {
				const out = child.stdout as PassThrough;
				child.kill();
				// not at once: a reader that does read gets the rest and the end of it
				expect(out.destroyed).toBe(false);
				await vi.advanceTimersByTimeAsync(2000);
				expect(out.destroyed).toBe(true);
			}
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("image builds and local tags", () => {
	const ID = `sha256:${"d".repeat(64)}`;
	const spec = {
		context: "/srv/stacks/.images/hello",
		dockerfile: "Dockerfile",
		tags: ["local/hello:b1", "local/hello:latest"],
		buildArgs: { VERSION: "1.2" },
	};
	const answer = (args: string[]) =>
		args[0] === "image" && args[1] === "inspect" ? { stdout: `${ID}\n` } : {};

	test("a build runs docker build with BuildKit, the context last and no network, privilege or entitlement flags", async () => {
		const { docker, streamed } = driver(answer);
		const lines: string[] = [];
		const r = await docker.buildImage(spec, { onLine: (l) => lines.push(l) });
		expect(r).toEqual({ imageId: ID });
		const call = streamed[0];
		expect(call?.args).toEqual([
			"build",
			"--progress=plain",
			"--file",
			"/srv/stacks/.images/hello/Dockerfile",
			"--tag",
			"local/hello:b1",
			"--tag",
			"local/hello:latest",
			"--build-arg",
			"VERSION=1.2",
			"--",
			"/srv/stacks/.images/hello",
		]);
		expect(call?.env?.DOCKER_BUILDKIT).toBe("1");
		const argv = JSON.stringify(call?.args);
		for (const flag of [
			"--network",
			"--allow",
			"--secret",
			"--ssh",
			"--privileged",
			"--cache-from",
			"--output",
		])
			expect(argv).not.toContain(flag);
	});

	test("a build may open its own folder, the Docker settings and a temporary folder of its own", async () => {
		const run: { file: string; args: string[]; tmp: string | undefined }[] = [];
		const docker = createRealDocker({
			tmpDir: scratch,
			// a server that can limit: one file of /usr is read, /etc/passwd is not
			exec: async (file, args) =>
				file !== "setpriv"
					? { code: 0, stdout: `${ID}\n`, stderr: "" }
					: args.at(-1) === "/etc/passwd"
						? { code: 1, stdout: "", stderr: "cat: Permission denied" }
						: { code: 0, stdout: "", stderr: "" },
			spawn: (file, args, opts) => {
				run.push({ file, args, tmp: opts?.env?.TMPDIR });
				const stdout = new PassThrough();
				const stderr = new PassThrough();
				return {
					stdout,
					stderr,
					kill() {},
					onExit(listener) {
						setImmediate(() => {
							stdout.end();
							stderr.end();
							listener(0);
						});
					},
				} as ReturnType<SpawnStream>;
			},
			wallPaths: {
				real: async (path) => ({ path, dir: true }),
				readable: async () => true,
				make: async () => {},
			},
		});
		await docker.buildImage(spec, {});
		const [build] = run;
		expect(build?.file).toBe("setpriv");
		const at = build?.args.indexOf("--") ?? 0;
		expect(build?.args.slice(at + 1, at + 3)).toEqual(["docker", "build"]);
		const rules = build?.args.slice(0, at).join("\n") ?? "";
		expect(rules).toContain(`read-file,read-dir:${spec.context}`);
		expect(rules).toMatch(/refer:\/var\/lib\/neo\/docker$/m);
		expect(build?.tmp).toContain("neo-docker-");
		expect(rules).toContain(`refer:${build?.tmp}`);
		expect(rules).not.toMatch(/:\/var\/lib\/neo\/stacks$/m);
		expect(rules).not.toMatch(/:\/srv\/stacks$/m);
	});

	test("the image id is read from the first tag after the build", async () => {
		const { docker, calls } = driver(answer);
		await docker.buildImage(spec, {});
		const inspect = calls.find((c) => c.args[1] === "inspect");
		expect(inspect?.args).toEqual([
			"image",
			"inspect",
			"--format",
			"{{.Id}}",
			"--",
			"local/hello:b1",
		]);
	});

	test("a failed build is an error that carries the last lines", async () => {
		const { docker, calls } = driver((args) =>
			args[0] === "build"
				? { code: 1, stderr: "ERROR: failed to solve: process exited with 2" }
				: {},
		);
		await expect(docker.buildImage(spec, {})).rejects.toMatchObject({
			message: expect.stringContaining("failed to solve"),
		});
		expect(calls.some((c) => c.args[1] === "inspect")).toBe(false);
	});

	test.each([
		["a tag outside local/", { tags: ["busybox:1"] }],
		["a tag with a registry host", { tags: ["localhost:5000/x:1"] }],
		["a tag with upper case", { tags: ["local/Hello:b1"] }],
		["a tag starting with a dash", { tags: ["-local/x:1"] }],
		["a tag without a version", { tags: ["local/hello"] }],
		["no tag", { tags: [] }],
		["a relative context", { context: "stacks/hello" }],
		["a context with NUL", { context: "/a\0b" }],
		["a Dockerfile above the context", { dockerfile: "../Dockerfile" }],
		["an absolute Dockerfile", { dockerfile: "/etc/passwd" }],
		["an empty Dockerfile", { dockerfile: "" }],
		["a build arg named with a dash", { buildArgs: { "A-B": "1" } }],
		["a build arg value with a line break", { buildArgs: { A: "1\n2" } }],
		["a build arg value with NUL", { buildArgs: { A: "1\0" } }],
	])("%s is refused before docker runs", async (_name, patch) => {
		const { docker, calls, streamed } = driver(answer);
		await expect(
			docker.buildImage({ ...spec, ...patch }, {}),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(calls).toEqual([]);
		expect(streamed).toEqual([]);
	});

	test("tagImage and removeImageTag take local/ refs only", async () => {
		const { docker, calls } = driver();
		await docker.tagImage("local/hello:b1", "local/hello:latest");
		await docker.removeImageTag("local/hello:b1");
		expect(calls.map((c) => c.args)).toEqual([
			["tag", "--", "local/hello:b1", "local/hello:latest"],
			["image", "rm", "--", "local/hello:b1"],
		]);
		for (const bad of ["busybox:1", "-x", "local/x y:1", "local/UP:1", ""]) {
			await expect(docker.removeImageTag(bad)).rejects.toMatchObject({
				code: "INVALID",
			});
			await expect(
				docker.tagImage(bad, "local/hello:latest"),
			).rejects.toMatchObject({ code: "INVALID" });
			await expect(
				docker.tagImage("local/hello:b1", bad),
			).rejects.toMatchObject({ code: "INVALID" });
		}
		expect(calls).toHaveLength(2);
	});

	test("a container record carries the image id of docker inspect", async () => {
		const { docker } = driver((args) =>
			args[0] === "inspect"
				? {
						stdout: JSON.stringify([
							{
								Id: "c".repeat(64),
								Name: "/web-1",
								Image: ID,
								Config: { Image: "local/hello:latest", Labels: {} },
								State: { Status: "running", Running: true },
								NetworkSettings: {},
							},
						]),
					}
				: {},
		);
		const c = await docker.container("c".repeat(12));
		expect(c).toMatchObject({ image: "local/hello:latest", imageId: ID });
	});
});
