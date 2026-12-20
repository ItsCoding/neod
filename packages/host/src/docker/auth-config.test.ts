import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, test } from "vitest";
import type { ComposeProject, SpawnStream } from "../ports.js";
import { withAuthConfig } from "./auth-config.js";
import { createDockerCli } from "./cli.js";
import { createComposeRunner } from "./compose.js";

const SECRET = "neo-t-registry-pw-9";
const login = { host: "ghcr.io", username: "neo-t", password: SECRET };
const tmp = () => mkdtempSync(join(tmpdir(), "neo-auth-test-"));

describe("withAuthConfig (D4)", () => {
	test("writes a 0600 config.json in a 0700 folder and removes both afterwards, also on failure", async () => {
		let seen = "";
		await withAuthConfig(tmp(), [login], async (dir) => {
			expect(statSync(dir as string).mode & 0o777).toBe(0o700);
			const file = join(dir as string, "config.json");
			expect(statSync(file).mode & 0o777).toBe(0o600);
			expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
				auths: {
					"ghcr.io": {
						auth: Buffer.from(`neo-t:${SECRET}`).toString("base64"),
					},
				},
			});
			seen = dir as string;
		});
		expect(existsSync(seen)).toBe(false);
		await expect(
			withAuthConfig(tmp(), [login], async (dir) => {
				seen = dir as string;
				throw new Error("boom");
			}),
		).rejects.toThrow("boom");
		expect(existsSync(seen)).toBe(false);
	});

	test("without logins nothing is written; Docker Hub uses its legacy key; bad hosts and control characters are refused", async () => {
		expect(await withAuthConfig(tmp(), [], async (dir) => dir)).toBeUndefined();
		await withAuthConfig(
			tmp(),
			[{ ...login, host: "docker.io" }],
			async (dir) => {
				const auths = JSON.parse(
					readFileSync(join(dir as string, "config.json"), "utf8"),
				).auths;
				expect(Object.keys(auths)).toEqual(["https://index.docker.io/v1/"]);
			},
		);
		await expect(
			withAuthConfig(
				tmp(),
				[{ ...login, host: "ghcr.io/evil" }],
				async () => 1,
			),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			withAuthConfig(tmp(), [{ ...login, password: "a\nb" }], async () => 1),
		).rejects.toMatchObject({ code: "INVALID" });
	});
});

describe("compose pull with logins", () => {
	const project: ComposeProject = {
		name: "blog",
		directory: "/srv/stacks/blog",
		files: ["/srv/stacks/blog/compose.yaml"],
		envFiles: [],
	};

	test("the login reaches docker only as DOCKER_CONFIG of the call, never in argv, and is gone after", async () => {
		const calls: { args: string[]; configDir?: string; config?: string }[] = [];
		const spawn: SpawnStream = (_file, args, opts) => {
			const dir = opts?.env?.DOCKER_CONFIG;
			const configDir = dir === "/var/lib/neo/docker" ? undefined : dir;
			calls.push({
				args,
				...(configDir
					? {
							configDir,
							config: readFileSync(join(configDir, "config.json"), "utf8"),
						}
					: {}),
			});
			const out = new PassThrough();
			const err = new PassThrough();
			let cb: ((c: number | null) => void) | null = null;
			queueMicrotask(() => {
				out.end();
				err.end();
				cb?.(0);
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
		const runner = createComposeRunner(
			createDockerCli(
				async () => ({ code: 0, stdout: "", stderr: "" }),
				spawn,
				{
					dockerConfigDir: "/var/lib/neo/docker",
				},
			),
			{ tmpDir: tmp() },
		);
		await runner.pull(project, { onLine: () => {}, auth: [login] });
		await runner.pull(project, { onLine: () => {} });
		const [withLogin, without] = calls;
		expect(withLogin?.configDir).toBeDefined();
		expect(withLogin?.configDir).not.toBe("/var/lib/neo/docker");
		expect(withLogin?.config).toContain(
			Buffer.from(`neo-t:${SECRET}`).toString("base64"),
		);
		expect(JSON.stringify(calls.map((c) => c.args))).not.toContain(SECRET);
		expect(existsSync(withLogin?.configDir as string)).toBe(false);
		expect(without?.configDir).toBeUndefined();
	});
});
