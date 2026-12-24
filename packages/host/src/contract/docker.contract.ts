import { randomBytes } from "node:crypto";
import { NeoError, type NeoErrorCode } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type {
	ComposeProject,
	ContainerRecord,
	DockerDriver,
	DockerEvent,
} from "../ports.js";

export type DockerContractGroup =
	| "core"
	| "compose"
	| "images"
	| "build"
	| "volumes"
	| "networks"
	| "logs"
	| "exec";

export interface DockerContractFixture {
	driver: DockerDriver;
	/** An image the target has without a network (busybox, pinned by digest on a real host). */
	busybox: string;
	/**
	 * Writes `files` into a fresh directory and returns the project over them (name as given, the files in the order of
	 * the record's keys, no env files). The directory is removed by `cleanup`.
	 */
	scratchDir(
		name: string,
		files: Record<string, string>,
	): Promise<ComposeProject>;
	/** A registry that holds `ref(tag)` after `push(tag)`; null when the target has none. */
	registry: {
		ref(tag: string): string;
		push(tag: string): Promise<void>;
	} | null;
	/** Removes everything the suite made: containers, volumes, networks and directories with the label `neo.test=1` or a `neo-t-` name. Never prunes. */
	cleanup(): Promise<void>;
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** Elapsed-time wait (phase 2 lesson R-6): never a poll count. */
async function waitFor<T>(
	what: string,
	probe: () => Promise<T | null | undefined | false>,
	timeoutMs: number,
): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = await probe();
		if (value) return value;
		if (Date.now() > deadline)
			throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
		await sleep(250);
	}
}

/** Every name the suite creates starts with `neo-t-`. */
export const contractProject = (label: string): string =>
	`neo-t-${label}-${randomBytes(3).toString("hex")}`;

const noop = () => {};

async function failure(promise: Promise<unknown>): Promise<NeoError> {
	try {
		await promise;
	} catch (error) {
		if (error instanceof NeoError) return error;
		throw error;
	}
	throw new Error("expected the call to fail");
}

const expectCode = async (promise: Promise<unknown>, code: NeoErrorCode) => {
	expect((await failure(promise)).code).toBe(code);
};

/** A service that serves HTTP on 8080 and carries the test label. */
const WEB = (image: string, extra = "") =>
	`services:
  web:
    image: ${image}
    command: ["httpd", "-f", "-p", "8080"]
    labels:
      neo.test: "1"
${extra}`;

/** Compose's own version rule for the real driver and the mock alike: 2.33 or newer. */
const atLeast = (version: string, major: number, minor: number): boolean => {
	const parts = version.replace(/^v/, "").split(".").map(Number);
	return (
		(parts[0] ?? 0) > major ||
		((parts[0] ?? 0) === major && (parts[1] ?? 0) >= minor)
	);
};

export function runDockerContract(
	name: string,
	factory: () => Promise<DockerContractFixture>,
	groups: DockerContractGroup[],
	opts: { skip?: string[] } = {},
): void {
	// A real host needs time: a compose up pulls nothing but still creates networks and volumes under TCG.
	describe(`DockerDriver contract (${name})`, { timeout: 180_000 }, () => {
		let fx: DockerContractFixture;
		let driver: DockerDriver;
		beforeEach(async (ctx) => {
			if (opts.skip?.some((prefix) => ctx.task.name.startsWith(prefix)))
				ctx.skip();
			fx = await factory();
			driver = fx.driver;
		});
		// Removing containers, volumes and networks on a real host can be slow when the VM is loaded.
		afterEach(async () => {
			await fx?.cleanup();
		}, 120_000);

		const up = async (project: ComposeProject, lines: string[] = []) =>
			driver.compose.up(project, {
				pull: "never",
				build: false,
				wait: false,
				waitTimeoutS: 60,
				onLine: (line) => lines.push(line),
			});

		const running = (project: ComposeProject): Promise<ContainerRecord> =>
			waitFor(
				"a running container",
				async () =>
					(await driver.compose.ps(project)).find((c) => c.state === "running"),
				30_000,
			);

		const web = async (
			label: string,
			extraFiles: Record<string, string> = {},
			extra = "",
		) => {
			const project = contractProject(label);
			return fx.scratchDir(project, {
				"compose.yaml": WEB(fx.busybox, extra),
				...extraFiles,
			});
		};

		if (groups.includes("core")) coreGroup();
		if (groups.includes("compose")) composeGroup();
		if (groups.includes("images")) imagesGroup();
		if (groups.includes("build")) buildGroup();
		if (groups.includes("volumes")) volumesGroup();
		if (groups.includes("networks")) networksGroup();
		if (groups.includes("logs")) logsGroup();
		if (groups.includes("exec")) execGroup();

		function execGroup() {
			describe("exec", () => {
				const MAX = 16 * 1024;
				const runIn = async (label: string) => {
					const project = await web(label);
					await up(project);
					return running(project);
				};
				const sh = (script: string) => ["sh", "-c", script];

				test("exec returns the exit code and both streams", async () => {
					const c = await runIn("exec-out");
					const r = await driver.exec({
						container: c.id,
						argv: sh("echo out; echo err >&2; exit 3"),
						timeoutMs: 20_000,
						maxBytes: MAX,
					});
					expect(r).toEqual({
						code: 3,
						stdout: "out\n",
						stderr: "err\n",
						truncated: { stdout: false, stderr: false },
						timedOut: false,
					});
				});

				test("exec cuts each stream at maxBytes and drops the rest", async () => {
					const c = await runIn("exec-cut");
					const r = await driver.exec({
						container: c.id,
						argv: sh("yes x | head -c 40000; echo done >&2"),
						timeoutMs: 20_000,
						maxBytes: MAX,
					});
					expect(r.stdout.length).toBe(MAX);
					expect(r.truncated).toEqual({ stdout: true, stderr: false });
					expect(r.stderr).toBe("done\n");
					expect(r.code).toBe(0);
				});

				test("exec runs in the given working directory", async () => {
					const c = await runIn("exec-cwd");
					const r = await driver.exec({
						container: c.id,
						argv: sh("pwd"),
						workdir: "/tmp",
						timeoutMs: 20_000,
						maxBytes: MAX,
					});
					expect(r.stdout).toBe("/tmp\n");
				});

				test("exec kills a command at the timeout", async () => {
					const c = await runIn("exec-timeout");
					const started = Date.now();
					const r = await driver.exec({
						container: c.id,
						argv: sh("echo before; sleep 60"),
						timeoutMs: 1500,
						maxBytes: MAX,
					});
					expect(r.timedOut).toBe(true);
					expect(r.stdout).toBe("before\n");
					expect(Date.now() - started).toBeLessThan(20_000);
				});

				test("exec of an unknown container is NOT_FOUND, of a stopped one CONFLICT", async () => {
					const spec = {
						argv: ["true"],
						timeoutMs: 5_000,
						maxBytes: MAX,
					};
					await expectCode(
						driver.exec({ container: "0123456789ab", ...spec }),
						"NOT_FOUND",
					);
					const c = await runIn("exec-stopped");
					await driver.containerAction(c.id, "stop");
					await expectCode(
						driver.exec({ container: c.id, ...spec }),
						"CONFLICT",
					);
				});

				test("exec refuses a hostile container id before anything runs", async () => {
					for (const id of ["-rf", "a b", "$(x)", "", "a\nb"])
						await expectCode(
							driver.exec({
								container: id,
								argv: ["true"],
								timeoutMs: 1000,
								maxBytes: MAX,
							}),
							"INVALID",
						);
				});
			});
		}

		function coreGroup() {
			describe("core", () => {
				test("info reports a server version and compose >= 2.33", async () => {
					const info = await driver.info();
					expect(info.available).toBe(true);
					expect(info.serverVersion).toMatch(/^\d+\.\d+/);
					expect(atLeast(info.composeVersion, 2, 33)).toBe(true);
					expect(info.rootDir.startsWith("/")).toBe(true);
				});

				test("containers lists the fixture's running container with its project label", async () => {
					const project = await web("list");
					await up(project);
					const found = await running(project);
					const all = await driver.containers({ project: project.name });
					const listed = all.find((c) => c.id === found.id);
					expect(listed).toBeDefined();
					expect(listed?.project).toBe(project.name);
					expect(listed?.service).toBe("web");
					expect(listed?.labels["com.docker.compose.project"]).toBe(
						project.name,
					);
					expect(listed?.labels["neo.test"]).toBe("1");
					expect(listed?.state).toBe("running");
					expect(listed?.startedAt).toBeGreaterThan(Date.now() - 600_000);
				});

				test("container of an unknown id is null", async () => {
					expect(await driver.container("0123456789ab")).toBeNull();
				});

				test("watch reports a start event and stops after unsubscribe", async () => {
					const events: DockerEvent[] = [];
					const project = await web("watch");
					const off = driver.watch((e) => events.push(e));
					try {
						await up(project);
						await waitFor(
							"a container start event",
							async () =>
								events.some(
									(e) =>
										e.type === "container" &&
										e.action === "start" &&
										e.project === project.name,
								),
							30_000,
						);
					} finally {
						off();
					}
					// Events already in flight when the last listener left may still arrive; after a short settle none do.
					await sleep(1000);
					const settled = events.length;
					await driver.compose.action(project, "restart", { onLine: noop });
					await sleep(1500);
					expect(events.length).toBe(settled);
				});

				test("hostile ids are INVALID before exec", async () => {
					for (const id of ["-rf", "a b", "$(x)", "", "a\nb", "x".repeat(70)]) {
						await expectCode(driver.container(id), "INVALID");
						await expectCode(driver.containerAction(id, "stop"), "INVALID");
						await expectCode(driver.removeImage(id), "INVALID");
						expect(() =>
							driver.logs([id], { tail: 1, follow: false }, noop),
						).toThrow(NeoError);
					}
				});
			});
		}

		function composeGroup() {
			describe("compose", () => {
				test("config of a valid project returns its services", async () => {
					const project = await web("config");
					const { model } = await driver.compose.config(project, {
						interpolate: true,
					});
					expect(Object.keys(model.services)).toEqual(["web"]);
					expect(model.services.web?.image).toBe(fx.busybox);
				});

				test("config of broken YAML is INVALID with the first error line", async () => {
					const project = await fx.scratchDir(contractProject("broken"), {
						"compose.yaml": "services:\n  web:\n    image: [unclosed\n",
					});
					const error = await failure(
						driver.compose.config(project, { interpolate: true }),
					);
					expect(error.code).toBe("INVALID");
					expect(error.message.length).toBeGreaterThan(0);
					expect(error.message).not.toContain("\n");
				});

				test("config with interpolate false keeps ${VAR}", async () => {
					const project = await fx.scratchDir(contractProject("interp"), {
						"compose.yaml": `services:
  web:
    image: ${fx.busybox}
    environment:
      GREETING: "hello \${NEO_T_WHO:-world}"
`,
					});
					const raw = await driver.compose.config(project, {
						interpolate: false,
					});
					const env = raw.model.services.web?.environment as
						| Record<string, string>
						| undefined;
					expect(env?.GREETING).toContain("${NEO_T_WHO:-world}");
					const done = await driver.compose.config(project, {
						interpolate: true,
					});
					const resolved = done.model.services.web?.environment as
						| Record<string, string>
						| undefined;
					expect(resolved?.GREETING).toBe("hello world");
				});

				test("merged text merges the files and fills in no value", async () => {
					const scratch = await fx.scratchDir(contractProject("merged"), {
						"compose.yaml": `services:
  web:
    image: ${fx.busybox}
    env_file: app.env
    environment:
      - BARE_KEY
      - FROM_DOTENV=\${DOTENV_SECRET}
    secrets: [s]
secrets:
  s:
    environment: SECRET_SOURCE
`,
						"app.env": "ENVFILE_KEY=leak-envfile-1111\n",
						"vars.env": [
							"DOTENV_SECRET=leak-dotenv-2222",
							"BARE_KEY=leak-bare-3333",
							"SECRET_SOURCE=leak-secret-4444",
							"",
						].join("\n"),
						"override.yaml": `services:
  web:
    volumes:
      - /srv/x:/x:ro
`,
					});
					const text = await driver.compose.mergedText({
						...scratch,
						envFiles: [`${scratch.directory}/vars.env`],
					});
					for (const part of [
						"${DOTENV_SECRET}",
						"BARE_KEY",
						"SECRET_SOURCE",
						"/x",
					])
						expect(text).toContain(part);
					expect(text).not.toContain("leak-");
				});

				test("up starts a busybox httpd service and ps shows it running", async () => {
					const project = await web("up");
					const lines: string[] = [];
					await up(project, lines);
					const container = await running(project);
					expect(container.service).toBe("web");
					expect(container.image).toContain("busybox");
					expect(lines.length).toBeGreaterThan(0);
				});

				test("up with an override puts the service on neo-proxy with the fixed IP", async () => {
					const project = await web(
						"proxy",
						{
							"override.yaml": `services:
  web:
    networks:
      neo-proxy:
        ipv4_address: 172.30.250.10
networks:
  neo-proxy:
    external: true
`,
						},
						"",
					);
					await up(project);
					const container = await running(project);
					const proxy = container.networks.find((n) => n.name === "neo-proxy");
					expect(proxy?.ip).toBe("172.30.250.10");
				});

				test("ports !reset in the override leaves no published port", async () => {
					const project = await fx.scratchDir(contractProject("ports"), {
						"compose.yaml": `services:
  web:
    image: ${fx.busybox}
    command: ["httpd", "-f", "-p", "8080"]
    ports:
      - "127.0.0.1:18080:8080"
    labels:
      neo.test: "1"
`,
						"override.yaml": `services:
  web:
    ports: !reset []
`,
					});
					await up(project);
					const container = await running(project);
					expect(container.ports.filter((p) => p.includes("->"))).toEqual([]);
				});

				test("action restart changes startedAt", async () => {
					const project = await web("restart");
					await up(project);
					const before = await running(project);
					await sleep(1100);
					await driver.compose.action(project, "restart", { onLine: noop });
					const after = await waitFor(
						"a new start time",
						async () => {
							const c = (await driver.compose.ps(project)).find(
								(x) => x.state === "running",
							);
							return c &&
								c.startedAt !== null &&
								before.startedAt !== null &&
								c.startedAt > before.startedAt
								? c
								: null;
						},
						30_000,
					);
					expect(after.id).toBe(before.id);
				});

				test("down removes the containers and keeps named volumes", async () => {
					const project = await web(
						"downkeep",
						{},
						`    volumes:
      - data:/data
volumes:
  data:
    labels:
      neo.test: "1"
`,
					);
					await up(project);
					await running(project);
					await driver.compose.down(project, { volumes: false, onLine: noop });
					expect(
						await driver.containers({ project: project.name, all: true }),
					).toEqual([]);
					const volumes = await driver.volumes();
					expect(volumes.map((v) => v.name)).toContain(`${project.name}_data`);
				});

				test("down with volumes removes them", async () => {
					const project = await web(
						"downall",
						{},
						`    volumes:
      - data:/data
volumes:
  data:
    labels:
      neo.test: "1"
`,
					);
					await up(project);
					await running(project);
					await driver.compose.down(project, { volumes: true, onLine: noop });
					const volumes = await driver.volumes();
					expect(volumes.map((v) => v.name)).not.toContain(
						`${project.name}_data`,
					);
				});

				test("up of an image that does not exist fails with NOT_FOUND and the image name", async () => {
					const missing = `localhost:5000/neo-test/missing-${randomBytes(3).toString("hex")}:1`;
					const project = await fx.scratchDir(contractProject("missing"), {
						"compose.yaml": WEB(missing),
					});
					const error = await failure(
						driver.compose.up(project, {
							pull: "always",
							build: false,
							wait: false,
							waitTimeoutS: 60,
							onLine: noop,
						}),
					);
					expect(error.code).toBe("NOT_FOUND");
					expect(error.message).toContain(missing);
				});
			});
		}

		function imagesGroup() {
			describe("images", () => {
				test("images lists the fixture images with sizes", async () => {
					const images = await driver.images();
					const busybox = images.find((i) => i.repoTags.includes(fx.busybox));
					expect(busybox).toBeDefined();
					expect(busybox?.sizeBytes).toBeGreaterThan(0);
					expect(busybox?.id.length).toBeGreaterThan(0);
				});

				test("pull from the fixture registry returns a digest", async (ctx) => {
					if (!fx.registry) return ctx.skip();
					const tag = `p${randomBytes(3).toString("hex")}`;
					await fx.registry.push(tag);
					const ref = fx.registry.ref(tag);
					const lines: string[] = [];
					const { digest } = await driver.pullImage(ref, {
						onLine: (l) => lines.push(l),
					});
					expect(digest).toMatch(/^sha256:[a-f0-9]{64}$/);
					expect(lines.length).toBeGreaterThan(0);
				});

				test("pulling a local/ reference is INVALID: it is Docker Hub's namespace as far as Docker knows", async () => {
					await expectCode(
						driver.pullImage("local/neo-t-pull:latest", {}),
						"INVALID",
					);
				});

				test("removeImage of an image used by a container is CONFLICT", async () => {
					const project = await web("rmi");
					await up(project);
					await running(project);
					const used = (await driver.images()).find((i) =>
						i.repoTags.includes(fx.busybox),
					);
					expect(used).toBeDefined();
					await expectCode(driver.removeImage(used?.id ?? ""), "CONFLICT");
				});

				test("pruneImages all false removes only dangling images", async () => {
					const bare = (id: string) => id.replace(/^sha256:/, "").slice(0, 12);
					const before = await driver.images();
					const dangling = new Set(
						before
							.filter((i) => i.repoTags.length === 0)
							.map((i) => bare(i.id)),
					);
					const tagged = before.filter((i) => i.repoTags.length > 0);
					const result = await driver.pruneImages({ all: false });
					for (const id of result.removed)
						expect(dangling.has(bare(id))).toBe(true);
					const after = await driver.images();
					for (const image of tagged)
						expect(after.some((i) => i.id === image.id)).toBe(true);
				});

				test("pruneImages with a list removes none that is not in it", async () => {
					const ids = async () => (await driver.images()).map((i) => i.id);
					const before = (await ids()).sort();
					expect(await driver.pruneImages({ all: true, only: [] })).toEqual({
						reclaimedBytes: 0,
						removed: [],
					});
					expect((await ids()).sort()).toEqual(before);
				});
			});
		}

		function buildGroup() {
			describe("build", () => {
				/** The tags a test made: removed at the end whatever happened (a real host keeps them otherwise). */
				const made: string[] = [];
				/** Stacks the test started: their containers go first, an image they use cannot be removed. */
				const stacks: ComposeProject[] = [];
				afterEach(async () => {
					for (const stack of stacks.splice(0))
						await driver.compose
							.down(stack, { volumes: true, onLine: noop })
							.catch(noop);
					for (const ref of made.splice(0))
						await driver.removeImageTag(ref).catch(noop);
				});

				const project = (label: string, message: string) =>
					fx.scratchDir(contractProject(label), {
						Dockerfile: `FROM ${fx.busybox}\nCOPY msg.txt /msg.txt\n`,
						"msg.txt": message,
					});
				const refs = (name: string, n: number) => {
					const tags = [`local/${name}:b${n}`, `local/${name}:latest`];
					made.push(...tags);
					return tags;
				};
				const build = (
					p: ComposeProject,
					tags: string[],
					buildArgs: Record<string, string> = {},
					dockerfile = "Dockerfile",
				) =>
					driver.buildImage(
						{ context: p.directory, dockerfile, tags, buildArgs },
						{ onLine: noop },
					);
				const imageOf = async (ref: string) =>
					(await driver.images()).find((i) => i.repoTags.includes(ref));

				test("a build tags both refs and returns the image id", async () => {
					const name = contractProject("img");
					const tags = refs(name, 1);
					const lines: string[] = [];
					const { imageId } = await driver.buildImage(
						{
							context: (await project("b1", "one")).directory,
							dockerfile: "Dockerfile",
							tags,
							buildArgs: {},
						},
						{ onLine: (l) => lines.push(l) },
					);
					expect(imageId).toMatch(/^sha256:[a-f0-9]{64}$/);
					expect(lines.length).toBeGreaterThan(0);
					for (const ref of tags)
						expect((await imageOf(ref))?.id).toBe(imageId);
				});

				test("a rebuild after a change gives a new id and moves :latest only", async () => {
					const name = contractProject("img");
					const first = await build(await project("b2a", "one"), refs(name, 1));
					const second = await build(
						await project("b2b", "two"),
						refs(name, 2),
					);
					expect(second.imageId).not.toBe(first.imageId);
					expect((await imageOf(`local/${name}:latest`))?.id).toBe(
						second.imageId,
					);
					expect((await imageOf(`local/${name}:b1`))?.id).toBe(first.imageId);
					expect((await imageOf(`local/${name}:b2`))?.id).toBe(second.imageId);
				});

				test("tagImage moves a tag to the image of another", async () => {
					const name = contractProject("img");
					const first = await build(await project("b3a", "one"), refs(name, 1));
					await build(await project("b3b", "two"), refs(name, 2));
					await driver.tagImage(`local/${name}:b1`, `local/${name}:latest`);
					expect((await imageOf(`local/${name}:latest`))?.id).toBe(
						first.imageId,
					);
				});

				test("removeImageTag drops one tag and keeps the image while another tag remains", async () => {
					const name = contractProject("img");
					const [b1, latest] = refs(name, 1) as [string, string];
					const { imageId } = await build(await project("b4", "one"), [
						b1,
						latest,
					]);
					await driver.removeImageTag(b1);
					const image = await imageOf(latest);
					expect(image?.id).toBe(imageId);
					expect(image?.repoTags).not.toContain(b1);
				});

				test("removeImage of an image with two names is CONFLICT and keeps both", async () => {
					const name = contractProject("img");
					const [b1, latest] = refs(name, 1) as [string, string];
					const { imageId } = await build(await project("b9", "one"), [
						b1,
						latest,
					]);
					await expectCode(driver.removeImage(imageId), "CONFLICT");
					const kept = (await driver.images()).find((i) => i.id === imageId);
					expect(kept?.repoTags).toEqual(expect.arrayContaining([b1, latest]));
				});

				test("removeImageTag of the last tag removes the image", async () => {
					const name = contractProject("img");
					const tags = refs(name, 1);
					const { imageId } = await build(await project("b5", "one"), tags);
					for (const ref of tags) await driver.removeImageTag(ref);
					expect((await driver.images()).some((i) => i.id === imageId)).toBe(
						false,
					);
				});

				test("refs outside local/ are refused before anything runs", async () => {
					const p = await project("b6", "one");
					await expectCode(build(p, ["busybox:evil"]), "INVALID");
					await expectCode(
						build(p, [`local/ok:b1`, "docker.io/x/y:b1"]),
						"INVALID",
					);
					await expectCode(build(p, ["local/UPPER:b1"]), "INVALID");
					await expectCode(build(p, []), "INVALID");
					await expectCode(
						driver.tagImage(fx.busybox, "local/neo-t-x:latest"),
						"INVALID",
					);
					await expectCode(
						driver.tagImage("local/neo-t-x:b1", "busybox:evil"),
						"INVALID",
					);
					await expectCode(driver.removeImageTag(fx.busybox), "INVALID");
					await expectCode(driver.removeImageTag("-x"), "INVALID");
				});

				test("a Dockerfile outside the context and hostile build args are INVALID", async () => {
					const p = await project("b7", "one");
					const tags = [`local/${contractProject("img")}:b1`];
					await expectCode(build(p, tags, {}, "../Dockerfile"), "INVALID");
					await expectCode(build(p, tags, {}, "/etc/passwd"), "INVALID");
					await expectCode(build(p, tags, { "A-B": "x" }), "INVALID");
					await expectCode(build(p, tags, { A: "x\ny" }), "INVALID");
				});

				test("a missing Dockerfile fails the build with a NeoError", async () => {
					const p = await project("b8", "one");
					const tags = refs(contractProject("img"), 1);
					await expectCode(build(p, tags, {}, "Nope"), "INVALID");
					expect(await imageOf(tags[0] ?? "")).toBeUndefined();
				});

				test("a container carries the id of the image it was created from, which a later move of the tag does not change", async () => {
					const name = contractProject("img");
					const first = await build(await project("b9a", "one"), refs(name, 1));
					const stack = await fx.scratchDir(contractProject("lcl"), {
						"compose.yaml": WEB(`local/${name}:latest`),
					});
					await up(stack);
					stacks.push(stack);
					const container = await running(stack);
					expect(container.imageId).toBe(first.imageId);
					const second = await build(
						await project("b9b", "two"),
						refs(name, 2),
					);
					expect(second.imageId).not.toBe(first.imageId);
					const again = (await driver.compose.ps(stack))[0];
					expect(again?.imageId).toBe(first.imageId);
					// and a container of a pulled image has the id of that image as well
					const busybox = (await driver.images()).find((i) =>
						i.repoTags.includes(fx.busybox),
					);
					const plain = await web("imgid");
					await up(plain);
					expect((await running(plain)).imageId).toBe(busybox?.id);
				});

				test("up of a local image that was never built fails and names the image", async () => {
					const missing = `local/neo-t-never-${randomBytes(3).toString("hex")}:latest`;
					const stack = await fx.scratchDir(contractProject("lcl"), {
						"compose.yaml": WEB(missing),
					});
					const error = await failure(up(stack));
					expect(error).toBeInstanceOf(NeoError);
					expect(error.message).toContain(missing);
				});
			});
		}

		function volumesGroup() {
			describe("volumes", () => {
				test("create, list and remove a local volume", async () => {
					const volume = contractProject("vol");
					await driver.createVolume({
						name: volume,
						driver: "local",
						options: {},
						labels: { "neo.test": "1" },
					});
					const listed = (await driver.volumes()).find(
						(v) => v.name === volume,
					);
					expect(listed?.driver).toBe("local");
					expect(listed?.labels["neo.test"]).toBe("1");
					await driver.removeVolume(volume);
					expect((await driver.volumes()).map((v) => v.name)).not.toContain(
						volume,
					);
				});

				test("remove of a volume in use is CONFLICT", async () => {
					const project = await web(
						"volbusy",
						{},
						`    volumes:
      - data:/data
volumes:
  data:
    labels:
      neo.test: "1"
`,
					);
					await up(project);
					await running(project);
					await expectCode(
						driver.removeVolume(`${project.name}_data`),
						"CONFLICT",
					);
				});

				test("volumeSizes has an entry for a used volume", async () => {
					const project = await web(
						"volsize",
						{},
						`    volumes:
      - data:/data
volumes:
  data:
    labels:
      neo.test: "1"
`,
					);
					await up(project);
					await running(project);
					const sizes = await driver.volumeSizes();
					expect(typeof sizes[`${project.name}_data`]).toBe("number");
				});
			});
		}

		function networksGroup() {
			describe("networks", () => {
				// 192.168.211.0/24 is neither a Docker pool of neo (D6) nor the dev target's LAN or libvirt NAT.
				test("create an internal network with a subnet and remove it", async () => {
					const net = contractProject("net");
					await driver.createNetwork({
						name: net,
						subnet: "192.168.211.0/24",
						gateway: "192.168.211.1",
						internal: true,
						labels: { "neo.test": "1" },
					});
					const found = (await driver.networks()).find((n) => n.name === net);
					expect(found?.internal).toBe(true);
					expect(found?.subnets[0]?.subnet).toBe("192.168.211.0/24");
					expect(found?.labels["neo.test"]).toBe("1");
					await driver.removeNetwork(net);
					expect((await driver.networks()).map((n) => n.name)).not.toContain(
						net,
					);
				});

				test("create of an overlapping subnet is CONFLICT", async () => {
					const first = contractProject("net1");
					await driver.createNetwork({
						name: first,
						subnet: "192.168.211.0/24",
						internal: false,
						labels: { "neo.test": "1" },
					});
					await expectCode(
						driver.createNetwork({
							name: contractProject("net2"),
							subnet: "192.168.211.0/25",
							internal: false,
							labels: { "neo.test": "1" },
						}),
						"CONFLICT",
					);
				});

				test("remove of a network with containers is CONFLICT", async () => {
					const project = await web("netbusy");
					await up(project);
					await running(project);
					await expectCode(
						driver.removeNetwork(`${project.name}_default`),
						"CONFLICT",
					);
				});
			});
		}

		function logsGroup() {
			describe("logs", () => {
				const printer = (script: string) =>
					`services:
  web:
    image: IMAGE
    command: ["sh", "-c", ${JSON.stringify(script)}]
    labels:
      neo.test: "1"
`;

				test("logs with tail returns the last lines with timestamps in order", async () => {
					const project = await fx.scratchDir(contractProject("logs"), {
						"compose.yaml": printer(
							"echo line1; echo line2; echo line3; echo line4; echo line5; sleep 3600",
						).replace("IMAGE", fx.busybox),
					});
					await up(project);
					const container = await running(project);
					const seen: { text: string; at: number; stream: string }[] = [];
					await waitFor(
						"five log lines",
						async () => {
							seen.length = 0;
							const handle = driver.logs(
								[container.id],
								{ tail: 3, follow: false },
								(l) => seen.push(l),
							);
							await handle.done;
							return seen.length >= 3;
						},
						20_000,
					);
					expect(seen.map((l) => l.text)).toEqual(["line3", "line4", "line5"]);
					expect(seen.every((l) => l.stream === "stdout")).toBe(true);
					for (let i = 1; i < seen.length; i++)
						expect(seen[i]?.at).toBeGreaterThanOrEqual(seen[i - 1]?.at ?? 0);
					expect(Math.abs((seen[0]?.at ?? 0) - Date.now())).toBeLessThan(
						600_000,
					);
				});

				test("follow delivers a new line within 5 s and stop ends it", async () => {
					const project = await fx.scratchDir(contractProject("follow"), {
						"compose.yaml": printer(
							"while true; do echo tick; sleep 1; done",
						).replace("IMAGE", fx.busybox),
					});
					await up(project);
					const container = await running(project);
					const lines: string[] = [];
					const handle = driver.logs(
						[container.id],
						{ tail: 1, follow: true },
						(l) => lines.push(l.text),
					);
					const first = Date.now();
					await waitFor("a tick", async () => lines.length > 0, 5_000);
					expect(Date.now() - first).toBeLessThan(5_000);
					handle.stop();
					await Promise.race([
						handle.done,
						sleep(5_000).then(() => {
							throw new Error("done did not resolve after stop");
						}),
					]);
					const settled = lines.length;
					await sleep(1500);
					expect(lines.length).toBe(settled);
				});
			});
		}
	});
}
