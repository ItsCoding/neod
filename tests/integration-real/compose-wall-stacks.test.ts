import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { buildReads } from "../../apps/server/src/stacks/build-reads.js";
import {
	composeProjectOf,
	stackLayout,
} from "../../apps/server/src/stacks/layout.js";
import type {
	ComposeProject,
	DockerDriver,
} from "../../packages/host/src/ports.js";
import {
	cleanupInnerDocker,
	ensureDockerHost,
	expectWallOn,
	innerDocker,
	TEST_IMAGES,
	targetDocker,
} from "./docker-host.js";
import { container, run, skipRealHost } from "./helpers.js";

// Stacks that use the less common forms of a compose file, deployed with the limit on what Compose may open: each has to
// work as it does without it. And what changes between neod's look and the start stays closed. The stacks lie where the
// server has them (`/srv/stacks`, their state under `/var/lib/neo/stacks`); the calls are the driver's own.

const MINUTES = 60_000;
const ROOTS = { projects: "/srv/stacks", state: "/var/lib/neo/stacks" };
const BUSYBOX = TEST_IMAGES.busybox?.tag ?? "busybox:1.37";
/** Folders outside every stack, made by these tests and removed by their exact names. */
const MORE = "/srv/neo-t-wall-more";
const CONTEXT = "/srv/neo-t-wall-ctx";
const DOCKERFILES = "/srv/neo-t-wall-df";
const CACHE = "/srv/neo-t-wall-cache";
const SECRETS = "/srv/neo-t-wall-sec";
const CLOSED = "/srv/neo-t-wall-closed";
const OUTSIDE = [MORE, CONTEXT, DOCKERFILES, CACHE, SECRETS, CLOSED];
const KEPT_BACK = "kept-back-value";
const REFUSED = /outside|permission denied|another stack's folder/i;

const image = (key: string) => `localhost:5000/neo-test/pwall-${key}:1`;

/** A program in the dev target as `neo`; its output. */
const asNeo = (args: string[], input?: string): string =>
	execFileSync("docker", ["exec", "-i", "-u", "neo", container, ...args], {
		input: input ?? "",
		encoding: "utf8",
	});

function put(path: string, text: string): void {
	asNeo(["mkdir", "-p", dirname(path)]);
	asNeo(["tee", path], text);
}

/** A link in place of a file or folder. */
function swap(path: string, target: string): void {
	asNeo(["rm", "-rf", path]);
	asNeo(["ln", "-s", target, path]);
}

describe.skipIf(skipRealHost)("stacks under the limit on Compose", () => {
	const made: string[] = [];
	let limited: DockerDriver;

	beforeAll(async () => {
		ensureDockerHost();
		cleanupInnerDocker();
		await expectWallOn();
		limited = targetDocker();
		run(["install", "-d", "-o", "neo", "-g", "neo", ...OUTSIDE]);
		run(["install", "-d", "-o", "neo", "-g", "neo", ROOTS.projects]);
	}, 45 * MINUTES);

	afterAll(() => {
		cleanupInnerDocker();
		run(["rm", "-rf", ...OUTSIDE, ...made]);
	}, 5 * MINUTES);

	/** A stack as the server lays it out. `files`: relative to the stack's folder. */
	function stack(
		key: string,
		model: Record<string, unknown>,
		files: Record<string, string> = {},
	) {
		const name = `neo-t-wall-${key}`;
		const id = `wt${String(made.length).padStart(10, "0")}`;
		const layout = stackLayout(ROOTS, {
			id,
			name,
			source: { kind: "inline" },
		});
		made.push(layout.projectDir, layout.neoDir);
		run(["rm", "-rf", layout.projectDir, layout.neoDir]);
		put(layout.composeFile, JSON.stringify(model));
		put(layout.override, "services: {}\n");
		put(layout.stackEnv, "");
		put(layout.secretsEnv, "");
		for (const [file, text] of Object.entries(files))
			put(resolve(layout.projectDir, file), text);
		const project: ComposeProject = composeProjectOf(name, layout, () => false);
		return { name, layout, project };
	}
	type Stack = ReturnType<typeof stack>;

	const built = (key: string, build: Record<string, unknown>) => ({
		services: {
			web: { image: image(key), command: ["sleep", "600"], build },
		},
	});

	/** What the deploy takes from the model for this one `up`. */
	async function buildsOf(s: Stack) {
		const { model } = await limited.compose.config(s.project, {
			interpolate: true,
		});
		return buildReads(model, {
			root: s.layout.projectDir,
			base: s.layout.composeDir,
		});
	}

	async function up(
		s: Stack,
		o: {
			build?: boolean;
			builds?: Awaited<ReturnType<typeof buildsOf>>;
		} = {},
	): Promise<void> {
		const said: string[] = [];
		try {
			await limited.compose.up(s.project, {
				pull: "never",
				build: o.build ?? false,
				...(o.builds ? { builds: o.builds } : {}),
				wait: true,
				waitTimeoutS: 120,
				onLine: (line) => said.push(line),
			});
		} catch (error) {
			// all of it, for the run that did not expect this (and for the ones that did: the words are Compose's)
			console.log(`WALL ${s.name}, docker said:\n${said.join("\n")}`);
			throw error;
		}
	}

	const down = (s: Stack) =>
		limited.compose.down(s.project, { volumes: true, onLine: () => {} });

	const inside = (s: Stack, ...args: string[]) =>
		innerDocker(["exec", `${s.name}-web-1`, ...args]);

	const hasImage = (key: string): boolean =>
		run(["docker", "image", "inspect", image(key)]).status === 0;

	test(
		"a build folder outside the stack: closed without the build section's word, built with it",
		async () => {
			put(`${MORE}/Dockerfile`, `FROM ${BUSYBOX}\nCOPY data.txt /data.txt\n`);
			put(`${MORE}/data.txt`, "from-outside");
			const s = stack("more", built("more", { context: MORE }));
			await expect(up(s, { build: true })).rejects.toThrow(REFUSED);
			expect(hasImage("more")).toBe(false);
			await up(s, { build: true, builds: await buildsOf(s) });
			expect(inside(s, "cat", "/data.txt")).toContain("from-outside");

			// the image is gone: an `up` from an action builds it again, and the other verbs run
			await down(s);
			innerDocker(["rmi", image("more")]);
			await up(s, { builds: await buildsOf(s) });
			expect(hasImage("more")).toBe(true);
			for (const verb of [
				"stop",
				"start",
				"pause",
				"unpause",
				"restart",
			] as const)
				await limited.compose.action(s.project, verb, { onLine: () => {} });
			expect(await limited.compose.ps(s.project)).toHaveLength(1);
			await down(s);
		},
		10 * MINUTES,
	);

	test(
		"a Dockerfile outside its build folder, with its own ignore file",
		async () => {
			const s = stack(
				"dockerfile",
				built("dockerfile", {
					context: "./app",
					dockerfile: "../docker/web.Dockerfile",
				}),
				{
					"app/data.txt": "context-file",
					"app/left-out.txt": "x",
					"docker/web.Dockerfile": `FROM ${BUSYBOX}\nCOPY . /in\n`,
					"docker/web.Dockerfile.dockerignore": "left-out.txt\n",
				},
			);
			await up(s, { build: true, builds: await buildsOf(s) });
			expect(inside(s, "ls", "/in")).toContain("data.txt");
			expect(inside(s, "ls", "/in")).not.toContain("left-out.txt");
			await down(s);
		},
		10 * MINUTES,
	);

	test(
		"a build folder and a Dockerfile both outside the stack, the second written from the first",
		async () => {
			put(`${CONTEXT}/data.txt`, "context-file");
			put(`${CONTEXT}/left-out.txt`, "x");
			put(`${DOCKERFILES}/web.Dockerfile`, `FROM ${BUSYBOX}\nCOPY . /in\n`);
			put(`${DOCKERFILES}/web.Dockerfile.dockerignore`, "left-out.txt\n");
			const s = stack(
				"far",
				built("far", {
					context: CONTEXT,
					dockerfile: "../neo-t-wall-df/web.Dockerfile",
				}),
			);
			await up(s, { build: true, builds: await buildsOf(s) });
			expect(inside(s, "ls", "/in")).toContain("data.txt");
			expect(inside(s, "ls", "/in")).not.toContain("left-out.txt");
			await down(s);
		},
		10 * MINUTES,
	);

	test(
		"a seccomp profile kept in the stack's state folder",
		async () => {
			const s = stack("seccomp", { services: {} });
			const profile = `${s.layout.neoDir}/profiles/all.json`;
			put(profile, '{"defaultAction":"SCMP_ACT_ALLOW"}');
			put(
				s.layout.composeFile,
				JSON.stringify({
					services: {
						web: {
							image: BUSYBOX,
							command: ["sleep", "600"],
							security_opt: [`seccomp:${profile}`],
						},
					},
				}),
			);
			await up(s);
			// 2: a filter is in place
			expect(inside(s, "grep", "Seccomp:", "/proc/1/status")).toMatch(/2/);
			await down(s);
		},
		10 * MINUTES,
	);

	test.for([
		["inside the stack's folder", "cachein", null],
		["outside the stack's folder", "cacheout", `${CACHE}/out`],
	] as const)(
		"a local build cache %s is written and read again",
		{ timeout: 10 * MINUTES },
		async ([, key, outside], { skip }) => {
			// the daemon's own store cannot export a cache unless it is containerd's
			skip(
				!innerDocker(["info", "--format", "{{.DriverStatus}}"]).includes(
					"io.containerd",
				),
				"the daemon keeps its images itself: no local cache export",
			);
			const dest = outside ?? `${ROOTS.projects}/neo-t-wall-${key}/cache`;
			const s = stack(
				key,
				built(key, {
					context: "./app",
					cache_from: [`type=local,src=${dest}`],
					cache_to: [`type=local,dest=${dest}`],
				}),
				{
					"app/Dockerfile": `FROM ${BUSYBOX}\nRUN echo ${key} > /made\n`,
				},
			);
			await up(s, { build: true, builds: await buildsOf(s) });
			expect(asNeo(["ls", dest])).toContain("index.json");
			await down(s);
			innerDocker(["rmi", image(key)]);
			await up(s, { build: true, builds: await buildsOf(s) });
			expect(inside(s, "cat", "/made")).toContain(key);
			await down(s);
		},
	);

	test(
		"files of secrets and configs outside the stack, also at a second up",
		async () => {
			put(`${SECRETS}/token`, "first-token");
			put(`${SECRETS}/settings`, "first-settings");
			const s = stack("secrets", {
				services: {
					web: {
						image: BUSYBOX,
						command: ["sleep", "600"],
						secrets: ["token"],
						configs: ["settings"],
					},
				},
				secrets: { token: { file: `${SECRETS}/token` } },
				configs: { settings: { file: `${SECRETS}/settings` } },
			});
			await up(s);
			expect(inside(s, "cat", "/run/secrets/token")).toContain("first-token");
			expect(inside(s, "cat", "/settings")).toContain("first-settings");
			put(`${SECRETS}/token`, "second-token");
			await up(s);
			expect(inside(s, "cat", "/run/secrets/token")).toContain("second-token");
			await down(s);
		},
		10 * MINUTES,
	);

	test(
		"an env file that leads out of the stack after it was looked at is not read",
		async () => {
			put(`${CLOSED}/vars.env`, `KEPT=${KEPT_BACK}\n`);
			const s = stack(
				"envswap",
				{
					services: {
						web: {
							image: BUSYBOX,
							command: ["sleep", "600"],
							env_file: ["./vars.env"],
						},
					},
				},
				{ "vars.env": "KEPT=mine\n" },
			);
			await limited.compose.config(s.project, { interpolate: true });
			swap(`${s.layout.projectDir}/vars.env`, `${CLOSED}/vars.env`);
			const error = await up(s).then(
				() => null,
				(e: Error) => e,
			);
			expect(error?.message).toMatch(REFUSED);
			expect(error?.message).not.toContain(KEPT_BACK);
			expect(await limited.compose.ps(s.project).catch(() => [])).toEqual([]);
		},
		10 * MINUTES,
	);

	test(
		"a stack folder that becomes a link to another stack's folder opens nothing of it",
		async () => {
			const service = { image: BUSYBOX, command: ["sleep", "600"] };
			const other = stack("other", {
				services: { web: { ...service, environment: { KEPT: KEPT_BACK } } },
			});
			const s = stack("folderswap", { services: { web: service } });
			await limited.compose.config(s.project, { interpolate: true });
			swap(s.layout.projectDir, other.layout.projectDir);
			const error = await up(s).then(
				() => null,
				(e: Error) => e,
			);
			expect(error?.message).toMatch(REFUSED);
			expect(error?.message).not.toContain(KEPT_BACK);
			expect(
				innerDocker([
					"ps",
					"-aq",
					"--filter",
					`label=com.docker.compose.project=${s.name}`,
				]).trim(),
			).toBe("");
		},
		10 * MINUTES,
	);

	test(
		"an additional context that is a link out of the stack: not built at all, never built empty",
		async () => {
			put(`${CLOSED}/more.txt`, "closed");
			const s = stack(
				"morelink",
				built("morelink", {
					context: "./app",
					additional_contexts: { more: "./common" },
				}),
				{ "app/Dockerfile": `FROM ${BUSYBOX}\nCOPY --from=more . /in\n` },
			);
			swap(`${s.layout.projectDir}/common`, CLOSED);
			await expect(
				up(s, { build: true, builds: await buildsOf(s) }),
			).rejects.toThrow(/common leads to/);
			expect(hasImage("morelink")).toBe(false);
		},
		10 * MINUTES,
	);

	test(
		"a build folder that leads out of the stack after it was looked at is not read",
		async () => {
			put(`${CLOSED}/Dockerfile`, `FROM ${BUSYBOX}\nCOPY . /in\n`);
			const s = stack("ctxswap", built("ctxswap", { context: "./app" }), {
				"app/Dockerfile": `FROM ${BUSYBOX}\n`,
			});
			const builds = await buildsOf(s);
			swap(`${s.layout.projectDir}/app`, CLOSED);
			await expect(up(s, { build: true, builds })).rejects.toThrow(REFUSED);
			expect(hasImage("ctxswap")).toBe(false);
		},
		10 * MINUTES,
	);
});
