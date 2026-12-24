import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cleanupInnerDocker, innerDocker, TEST_IMAGES } from "./docker-host.js";
import { seedImages } from "./docker-install.js";
import {
	container,
	install,
	ok,
	releaseTarball,
	removeNeo,
	run,
	sh,
	skipRealHost,
} from "./helpers.js";
import { Api, setEnv, waitFor } from "./vm-api.js";

// 3.9: images, volumes, networks and registry logins on a real host (the dev target: neo.service, Docker from install
// stage 72). A second registry with htpasswd login runs in the target on 127.0.0.1:5001 (`NEO_TEST_REGISTRY=1` lets neo
// reach it over http). Not verified here, only on the NUC: Docker Hub / ghcr.io logins and rate limits.

const remote = `/var/tmp/neo-t-images-${process.pid}`;
const PASSWORD = "an owner password for the test";
const MINUTES = 60_000;
const BUSYBOX = TEST_IMAGES.busybox?.tag ?? "busybox:1.37";
const REGISTRY_IMAGE = TEST_IMAGES.registry?.tag ?? "registry:3";
const AUTH_REGISTRY = "neo-t-auth-registry";
const HOST = "localhost:5001";
const PRIVATE = `${HOST}/neo-test/priv:1`;
const USER = "neo-t-user";
const REG_PASSWORD = "neo-t-registry-pass-77";
// htpasswd -nbB neo-t-user neo-t-registry-pass-77
const HTPASSWD =
	"neo-t-user:$2y$05$wYGbfgF33Tdf7LOFHWeGguLrfB9ReTH3mFfJO3FTYuUwU/iE2AdhS";
const STACK = "neo-t-priv";
const VOLUME = "neo-t-img-vol";
const NETWORK = "neo-t-img-net";

let api: Api;
let work = "";

const failure = (path: string, body: unknown): string => {
	const answer = api.mutate(path, body);
	if (!answer.error)
		throw new Error(`${path} was accepted: ${JSON.stringify(body)}`);
	return JSON.stringify(answer.error);
};

describe.skipIf(skipRealHost)(
	"images, volumes, networks and registries through neo.service",
	() => {
		beforeAll(async () => {
			work = mkdtempSync(join(tmpdir(), "neo-images-"));
			execFileSync("tar", ["-xzf", releaseTarball(), "-C", work]);
			cleanupInnerDocker();
			removeNeo();
			ok(["mkdir", "-p", `${remote}/a`]);
			execFileSync("docker", ["cp", `${work}/.`, `${container}:${remote}/a/`]);
			const r = install(`${remote}/a`, "--no-virtio-win");
			if (r.status !== 0)
				throw new Error(`install.sh failed (${r.status}): ${r.err}\n${r.out}`);
			seedImages();
			api = new Api();
			api.signIn(r.out, PASSWORD);
			setEnv("NEO_FEATURES", "home,docker,settings");
			setEnv("NEO_TEST_REGISTRY", "1");
			sh("systemctl restart neo.service");
			await api.waitHealthy();
			api.login(PASSWORD);

			// the registry with a login, and a private image in it
			run(["docker", "rm", "-f", AUTH_REGISTRY]);
			ok(["mkdir", "-p", "/var/tmp/neo-t-auth"]);
			ok([
				"bash",
				"-c",
				`printf '%s\\n' '${HTPASSWD}' > /var/tmp/neo-t-auth/htpasswd`,
			]);
			innerDocker([
				"run",
				"-d",
				"--name",
				AUTH_REGISTRY,
				"--publish",
				"127.0.0.1:5001:5000",
				"--tmpfs",
				"/var/lib/registry",
				"-v",
				"/var/tmp/neo-t-auth:/auth:ro",
				"-e",
				"REGISTRY_AUTH=htpasswd",
				"-e",
				"REGISTRY_AUTH_HTPASSWD_REALM=neo-test",
				"-e",
				"REGISTRY_AUTH_HTPASSWD_PATH=/auth/htpasswd",
				REGISTRY_IMAGE,
			]);
			await waitFor(
				"the registry to answer",
				() =>
					run([
						"curl",
						"-s",
						"-o",
						"/dev/null",
						"-w",
						"%{http_code}",
						`http://${HOST}/v2/`,
					]).out.trim() === "401",
				60_000,
			);
			innerDocker(["tag", BUSYBOX, PRIVATE]);
			ok([
				"bash",
				"-c",
				`printf %s '${REG_PASSWORD}' | docker --config /var/tmp/neo-t-auth/cfg login -u ${USER} --password-stdin ${HOST} && docker --config /var/tmp/neo-t-auth/cfg push ${PRIVATE}`,
			]);
			innerDocker(["rmi", PRIVATE]);
		}, 60 * MINUTES);

		afterAll(() => {
			const ids = run([
				"docker",
				"ps",
				"-aq",
				"--filter",
				"label=dev.neo.stack",
			])
				.out.split("\n")
				.filter(Boolean);
			if (ids.length > 0) run(["docker", "rm", "-f", "-v", ...ids]);
			run(["docker", "rm", "-f", "-v", AUTH_REGISTRY]);
			run(["docker", "volume", "rm", VOLUME]);
			run(["docker", "network", "rm", NETWORK]);
			run(["rm", "-rf", "/var/tmp/neo-t-auth"]);
			cleanupInnerDocker();
			sh("rm -rf /srv/stacks/neo-t-*");
			run([
				"bash",
				`${remote}/a/neo/install/uninstall.sh`,
				"--purge-data",
				"--yes",
			]);
			removeNeo();
			run(["rm", "-rf", remote]);
			rmSync(work, { recursive: true, force: true });
		}, 10 * MINUTES);

		it("lists images, volumes, networks and containers of the real Docker", () => {
			const images = api.query<{ repo: string | null }[]>("docker.images.list");
			expect(images.some((i) => i.repo === "busybox")).toBe(true);
			const networks = api.query<{ name: string; system: boolean }[]>(
				"docker.networks.list",
			);
			expect(networks.find((n) => n.name === "neo-proxy")?.system).toBe(true);
			expect(api.query<unknown[]>("docker.volumes.list")).toBeInstanceOf(Array);
			expect(
				api.query<unknown[]>("docker.containers.list", { all: true }),
			).toBeInstanceOf(Array);
		});

		it("refuses hostile references and names before Docker sees them", () => {
			expect(
				failure("docker.images.pull", { ref: "--rm", opId: api.opId() }),
			).toMatch(/BAD_REQUEST/);
			expect(
				failure("docker.images.pull", { ref: "a b", opId: api.opId() }),
			).toMatch(/BAD_REQUEST/);
			expect(failure("docker.images.remove", { id: "-f" })).toMatch(
				/BAD_REQUEST/,
			);
			expect(
				failure("docker.volumes.create", { name: "-v", driver: "local" }),
			).toMatch(/BAD_REQUEST/);
			expect(failure("docker.networks.remove", { name: "$(id)" })).toMatch(
				/BAD_REQUEST/,
			);
			expect(
				failure("docker.containers.action", { id: "-rf", action: "stop" }),
			).toMatch(/BAD_REQUEST/);
			expect(run(["ls", "/tmp/pwned"]).status).not.toBe(0);
		});

		it("creates and removes a volume (typed name) and a network (overlap refused, system network kept)", () => {
			api.do("docker.volumes.create", { name: VOLUME, driver: "local" });
			expect(
				api
					.query<{ name: string }[]>("docker.volumes.list")
					.some((v) => v.name === VOLUME),
			).toBe(true);
			expect(
				failure("docker.volumes.remove", { name: VOLUME, confirm: "wrong" }),
			).toMatch(/BAD_REQUEST|INVALID|CONFLICT/);
			api.do("docker.volumes.remove", { name: VOLUME, confirm: VOLUME });
			expect(run(["docker", "volume", "inspect", VOLUME]).status).not.toBe(0);

			api.do("docker.networks.create", {
				name: NETWORK,
				subnet: "192.168.77.0/24",
				internal: false,
			});
			// a second network on the same range overlaps
			expect(
				failure("docker.networks.create", {
					name: `${NETWORK}-2`,
					subnet: "192.168.77.0/25",
					internal: false,
				}),
			).toBeTruthy();
			expect(
				failure("docker.networks.remove", { name: "neo-proxy" }),
			).toBeTruthy();
			api.do("docker.networks.remove", { name: NETWORK });
			expect(run(["docker", "network", "inspect", NETWORK]).status).not.toBe(0);
		});

		it(
			"pulls an image by job and reports its digest",
			async () => {
				const started = api.do<{ jobId: string }>("docker.images.pull", {
					ref: BUSYBOX,
					opId: api.opId(),
				});
				const job = await api.job(started.jobId, 5 * MINUTES);
				expect(job.state, job.message).toBe("succeeded");
				expect(JSON.stringify(job.result)).toMatch(/sha256:[a-f0-9]{64}/);
			},
			6 * MINUTES,
		);

		it(
			"keeps registry credentials out of the answers, the journal, argv and the files; a stack pulls a private image only with the login",
			async () => {
				const compose = `services:\n  web:\n    image: ${PRIVATE}\n    command: ["sleep", "3600"]\n`;
				api.do("stacks.create", {
					opId: api.opId(),
					name: STACK,
					source: { kind: "inline" },
					compose,
					tags: [],
					description: "",
					env: [],
					internal: null,
					publicHostname: null,
					deploy: false,
				});
				// without a login the pull is refused and nothing runs
				const denied = api.do<{ jobId: string }>("stacks.deploy", {
					name: STACK,
					opId: api.opId(),
					acknowledge: [],
				});
				const failed = await api.job(denied.jobId, 5 * MINUTES);
				expect(failed.state).toBe("failed");
				expect(
					run([
						"docker",
						"ps",
						"-aq",
						"--filter",
						`label=com.docker.compose.project=${STACK}`,
					]).out.trim(),
				).toBe("");

				// a wrong password: the test fails and says so without echoing it
				const bad = api.do<{ id: string }>("docker.registries.add", {
					host: HOST,
					username: USER,
					password: "not-the-password-1",
					note: "",
					allowLan: true,
				});
				const badTest = api.mutate("docker.registries.test", { id: bad.id });
				expect(JSON.stringify(badTest)).not.toContain("not-the-password-1");
				expect(JSON.stringify(badTest)).toMatch(
					/lastCheck|error|login|denied|unauthori/i,
				);
				api.do("docker.registries.remove", { id: bad.id });

				const added = api.do<Record<string, unknown> & { id: string }>(
					"docker.registries.add",
					{
						host: HOST,
						username: USER,
						password: REG_PASSWORD,
						note: "",
						allowLan: true,
					},
				);
				expect(JSON.stringify(added)).not.toContain(REG_PASSWORD);
				expect(
					JSON.stringify(api.query("docker.registries.list")),
				).not.toContain(REG_PASSWORD);
				const tested = api.do<{ lastCheck: { ok: boolean } | null }>(
					"docker.registries.test",
					{ id: added.id },
				);
				expect(JSON.stringify(tested)).toContain("true");

				const deployed = api.do<{ jobId: string }>("stacks.deploy", {
					name: STACK,
					opId: api.opId(),
					acknowledge: [],
				});
				const job = await api.job(deployed.jobId, 10 * MINUTES);
				expect(job.state, job.message).toBe("succeeded");
				expect(
					run([
						"docker",
						"ps",
						"-q",
						"--filter",
						`label=com.docker.compose.project=${STACK}`,
					]).out.trim(),
				).not.toBe("");

				// the password is nowhere neo or Docker could have left it
				const journal = run([
					"journalctl",
					"-u",
					"neo.service",
					"--no-pager",
				]).out;
				expect(journal).not.toContain(REG_PASSWORD);
				const units = run(["journalctl", "--no-pager", "-o", "cat"]).out;
				expect(units).not.toContain(REG_PASSWORD);
				// Both searches: the folders are there after the install and root reads all in them, so status 1 and no message
				// is grep having looked and found nothing.
				expect(
					run([
						"grep",
						"-rIl",
						"--exclude-dir=proc",
						REG_PASSWORD,
						"/var/lib/neo",
						"/etc/neo",
					]),
				).toEqual({ status: 1, out: "", err: "" });
				expect(
					run([
						"bash",
						"-c",
						"find /tmp /var/tmp /var/lib/neo -type d -name 'neo-docker-??????' 2>/dev/null",
					]).out.trim(),
				).toBe("");
				expect(run(["grep", "-rl", "auths", "/var/lib/neo/docker"])).toEqual({
					status: 1,
					out: "",
					err: "",
				});
			},
			20 * MINUTES,
		);

		it(
			"a new :1 in the registry makes an update available; update with redeploy moves the stack; prune removes dangling images only",
			async () => {
				const stackContainer = () =>
					run([
						"docker",
						"ps",
						"-q",
						"--filter",
						`label=com.docker.compose.project=${STACK}`,
					]).out.trim();
				const imageOf = (id: string) =>
					ok(["docker", "inspect", "--format", "{{.Image}}", id]).trim();
				const before = imageOf(stackContainer());
				// New content under the same tag, as if somebody else pushed it: commit, push with the login, then forget the
				// new image locally and give the old one its tag back, so only the old digest is known on this host.
				const OLD = `${HOST}/neo-test/priv:old`;
				innerDocker(["rm", "-f", "neo-t-img-src"]);
				innerDocker(["run", "--name", "neo-t-img-src", BUSYBOX, "true"]);
				const fresh = innerDocker(["commit", "neo-t-img-src"]).trim();
				innerDocker(["rm", "-f", "neo-t-img-src"]);
				innerDocker(["tag", PRIVATE, OLD]);
				innerDocker(["tag", fresh, PRIVATE]);
				ok(["docker", "--config", "/var/tmp/neo-t-auth/cfg", "push", PRIVATE]);
				innerDocker(["rmi", PRIVATE]);
				innerDocker(["rmi", "-f", fresh]);
				innerDocker(["tag", OLD, PRIVATE]);
				innerDocker(["rmi", OLD]);

				const checked = api.do<
					{
						repo: string | null;
						tag: string | null;
						update: { available: boolean; error: string | null } | null;
					}[]
				>("docker.images.checkUpdates", {});
				const mine = checked.find(
					(i) => i.repo === `${HOST}/neo-test/priv` && i.tag === "1",
				);
				expect(mine?.update?.error).toBeNull();
				expect(mine?.update?.available).toBe(true);

				const updated = api.do<{ jobId: string }>("docker.images.update", {
					ref: PRIVATE,
					redeploy: true,
					opId: api.opId(),
				});
				const job = await api.job(updated.jobId, 10 * MINUTES);
				expect(job.state, job.message).toBe("succeeded");
				await waitFor(
					"the stack to run the new image",
					() => {
						const id = stackContainer();
						return id !== "" && imageOf(id) !== before;
					},
					5 * MINUTES,
					2000,
				);

				// a dangling image goes with prune (all: false); an image in use and the test images stay
				innerDocker(["run", "--name", "neo-t-img-dangle", BUSYBOX, "true"]);
				innerDocker(["commit", "neo-t-img-dangle"]);
				innerDocker(["rm", "-f", "neo-t-img-dangle"]);
				// The iCloud and Takeout worker images that the installs of earlier files of the shard built lose their tag to the next
				// build and are dangling then, but a prune keeps them on purpose: they carry the worker label (neo.icloud.tag,
				// neo.takeout.tag) or are named by IMAGE_ID of an installed release. Only the others are the test's business.
				const pinned = run([
					"bash",
					"-c",
					"cat /opt/neo/releases/*/app/*/IMAGE_ID 2>/dev/null; true",
				])
					.out.split("\n")
					.map((id) => id.trim())
					.filter(Boolean);
				const isWorker = (id: string) =>
					pinned.includes(id) ||
					/"neo\.(icloud|takeout)\.tag"/.test(
						run([
							"docker",
							"image",
							"inspect",
							"--format",
							"{{json .Config.Labels}}",
							id,
						]).out,
					);
				// With the containerd image store an id is the manifest's digest, and Docker can list one as dangling that also has
				// a name (an earlier file of the shard pushed busybox itself under a name of its own). A prune keeps that one.
				const named = () =>
					run([
						"docker",
						"images",
						"--no-trunc",
						"--format",
						"{{.ID}} {{.Repository}}",
					])
						.out.split("\n")
						.map((line) => line.split(" "))
						.filter(([, repo]) => repo && repo !== "<none>")
						.map(([id]) => id);
				const dangling = () => {
					const kept = new Set(named());
					return run([
						"docker",
						"images",
						"-q",
						"--no-trunc",
						"--filter",
						"dangling=true",
					])
						.out.split("\n")
						.filter(Boolean)
						.filter((id) => !kept.has(id) && !isWorker(id));
				};
				expect(dangling().length).toBeGreaterThan(0);
				api.do("docker.images.prune", { all: false });
				// what is left, with its labels and the containers that exist, for the message of a failure
				const left = dangling();
				const why =
					left.length === 0
						? ""
						: [
								run([
									"docker",
									"image",
									"inspect",
									"--format",
									"{{.Id}} created={{.Created}} tags={{.RepoTags}} labels={{json .Config.Labels}}",
									...left,
								]).out,
								run([
									"docker",
									"ps",
									"-a",
									"--no-trunc",
									"--format",
									"{{.ID}} image={{.Image}} {{.Names}} {{.Status}}",
								]).out,
							].join("\n");
				// why the prune left them: what Docker itself says to removing each one, and the engine's image store
				const attempts =
					left.length === 0
						? ""
						: [
								...left.map((id) => {
									const r = run([
										"docker",
										"image",
										"inspect",
										"--format",
										"{{.Id}} labels={{json .Config.Labels}}",
										id,
									]);
									return `labels ${id}: exit ${r.status} ${r.out}${r.err}`.trim();
								}),
								...left.map((id) => {
									const r = run([
										"docker",
										"image",
										"inspect",
										"--format",
										"{{.Id}} parent={{.Parent}} digests={{.RepoDigests}} created={{.Created}}",
										id,
									]);
									return `inspect ${id}: exit ${r.status} ${r.out}${r.err}`.trim();
								}),
								// last, because it removes the image
								...left.map((id) => {
									const r = run(["docker", "image", "rm", id]);
									return `rm ${id}: exit ${r.status} ${r.out}${r.err}`.trim();
								}),
								run(["docker", "info", "--format", "{{.DriverStatus}}"]).out,
							].join("\n");
				expect(left, `${why}\n${attempts}`).toEqual([]);
				expect(run(["docker", "image", "inspect", BUSYBOX]).status).toBe(0);
				expect(stackContainer()).not.toBe("");
			},
			20 * MINUTES,
		);
	},
);
