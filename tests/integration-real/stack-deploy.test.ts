import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ensureRegistry, REGISTRY } from "./docker-fixture.js";
import { cleanupInnerDocker, innerDocker, TEST_IMAGES } from "./docker-host.js";
import { seedImages } from "./docker-install.js";
import {
	container,
	copyTrpcWs,
	install,
	ok,
	releaseTarball,
	removeNeo,
	root,
	run,
	sh,
	skipRealHost,
} from "./helpers.js";
import { Api, setEnv, sleep, waitFor } from "./vm-api.js";

// 3.5: the deploy engine on a real host (the dev target: Docker from install stage 72, neo.service as a systemd unit,
// jobs as transient systemd units running as `neo`). Everything goes through the running neo.service and its HTTP API,
// the way the web app does; `stack-deploy-client.mjs` (run in the container with the release's Node) stands in for the
// browser's `jobs.logTail` subscription. Not verified here, only on the NUC: the LAN firewall, a published port on the
// LAN address, KVM, the NAS.

const remote = `/var/tmp/neo-stack-deploy-${process.pid}`;
const CLIENT = `${remote}/stack-deploy-client.mjs`;
const NODE = "/opt/neo/node/bin/node";
const PASSWORD = "an owner password for the test";
const ORIGIN = "http://localhost:8080";
const MINUTES = 60_000;
const BUSYBOX = TEST_IMAGES.busybox?.tag ?? "busybox:1.37";
const SECRET = "neo-t-secret-value-1";
const STACKS_STATE = "/var/lib/neo/stacks";
const DIR_STACK = "/srv/neo-t-dirstack";
/** A folder that stacks share, outside every stack's own: a build may name it without a question. */
const SHARED = "/srv/neo-t-wall-shared";
/** The line of a deploy log that says Compose was limited. */
const LIMITED =
	"Compose may open only this stack's own folder and what it needs to run";
const OLD_UNIT = "/etc/systemd/system/neo.service.d/zz-neo-t-old-filter.conf";
const RB_REPO = `${REGISTRY}/neo-test/p-rb`;

let api: Api;
let work = "";

const names = [
	"inline",
	"dir",
	"secret",
	"health",
	"back",
	"restart",
	"vols",
	"vols2",
	"envsrc",
	"keep",
	"linked",
	"cancel",
	"off",
	"oldunit",
	"cache",
];
const jobLog = (jobId: string): string =>
	ok(["cat", `/var/lib/neo/jobs/${jobId}/log`]);
/** The Home items of the limit on what Compose may open. */
const wallItems = () =>
	api
		.query<{ id: string; title: string; detail: string }[]>("attention.list")
		.filter((item) => item.id.startsWith("compose-wall"));
const wallCheck = (): string => run(["neo", "docker", "wall-check"]).out;
const stackName = (short: string) => `neo-t-${short}`;

/** The last lines of neo's journal, for a call that failed with an internal error. */
const journal = (): string =>
	run(["journalctl", "-u", "neo.service", "-n", "25", "--no-pager"]).out;

const create = (
	short: string,
	compose: string,
	extra: Record<string, unknown> = {},
) => {
	try {
		return api.do("stacks.create", {
			opId: api.opId(),
			name: stackName(short),
			source: { kind: "inline" },
			compose,
			tags: [],
			description: "",
			env: [],
			internal: null,
			publicHostname: null,
			deploy: false,
			...extra,
		});
	} catch (error) {
		const dbg = run([
			"bash",
			"-c",
			"ls -ld /srv/stacks /var/lib/neo/stacks; id neo; systemctl show neo.service -p ProtectSystem -p ReadWritePaths -p StateDirectory; cat /etc/systemd/system/neo.service.d/*.conf; grep -n STACKS /etc/neo/neo.env; runuser -u neo -- bash -c 'mkdir -p /srv/stacks/dbg && echo ok > /srv/stacks/dbg/x && ls -l /srv/stacks/dbg' 2>&1",
		]);
		throw new Error(
			`${error instanceof Error ? error.message : error}\n${journal()}\n${dbg.out}${dbg.err}`,
		);
	}
};

/** The message of a job that did not end as a case expects: its log, with all that Docker said, comes with it. */
const why = (
	jobId: string,
	job: { state: string; message?: string | null },
	wanted = "succeeded",
): string =>
	job.state === wanted
		? (job.message ?? "")
		: `${job.message}\n${jobLog(jobId)}`;

const deploy = async (short: string, acknowledge: string[] = []) => {
	const started = api.do<{ jobId: string; rev: number }>("stacks.deploy", {
		name: stackName(short),
		opId: api.opId(),
		acknowledge,
	});
	return { ...started, job: await api.job(started.jobId, 10 * MINUTES) };
};

const revisions = (short: string) =>
	api.query<
		{
			rev: number;
			result: string;
			note: string | null;
			images: { service: string; image: string; digest: string | null }[];
		}[]
	>("stacks.revisions", { name: stackName(short), limit: 20 });

const stackDetail = (short: string) =>
	api.query<{
		id: string;
		state: string;
		deployedRev: number | null;
		containerList: { id: string; state: string; startedAt: number | null }[];
	}>("stacks.get", { name: stackName(short) });

const containerIds = (short: string): string[] =>
	run([
		"docker",
		"ps",
		"-aq",
		"--filter",
		`label=com.docker.compose.project=${stackName(short)}`,
	])
		.out.split("\n")
		.filter(Boolean);

const inspect = (id: string, format: string): string =>
	ok(["docker", "inspect", "--format", format, id]).trim();

const web = (command: string, extra = "") =>
	`services:\n  web:\n    image: ${BUSYBOX}\n    command: ${command}\n${extra}`;

const logTail = (jobId: string): string[] => {
	const r = run(
		[
			NODE,
			CLIENT,
			JSON.stringify({
				cmd: "logtail",
				origin: ORIGIN,
				cookie: api.cookie,
				id: jobId,
			}),
		],
		undefined,
		300_000,
	);
	if (r.status !== 0) throw new Error(`logtail failed: ${r.err}`);
	return r.out
		.split("\n")
		.filter(Boolean)
		.flatMap((l) => (JSON.parse(l) as { lines: string[] }).lines);
};

/** `repo:tag` images with different content, pushed to the fixture registry (the local tags are removed, so a pull is a pull). */
function makeRollbackImages(): void {
	ensureRegistry();
	for (const tag of ["v1", "v2"]) {
		innerDocker(["rm", "-f", "neo-t-rb-src"]);
		innerDocker([
			"run",
			"--name",
			"neo-t-rb-src",
			BUSYBOX,
			"sh",
			"-c",
			`echo ${tag} > /marker`,
		]);
		innerDocker(["commit", "neo-t-rb-src", `${RB_REPO}:${tag}`]);
		innerDocker(["rm", "-f", "neo-t-rb-src"]);
		innerDocker(["push", `${RB_REPO}:${tag}`]);
		innerDocker(["rmi", `${RB_REPO}:${tag}`]);
	}
}

describe.skipIf(skipRealHost)("stack deploy through neo.service", () => {
	beforeAll(async () => {
		work = mkdtempSync(join(tmpdir(), "neo-stack-deploy-"));
		execFileSync("tar", ["-xzf", releaseTarball(), "-C", work]);
		// what an earlier, interrupted run left
		cleanupInnerDocker();
		sh(`rm -rf ${DIR_STACK} /srv/stacks/neo-t-* /srv/stacks/dbg`);
		removeNeo();
		ok(["mkdir", "-p", `${remote}/a`]);
		execFileSync("docker", ["cp", `${work}/.`, `${container}:${remote}/a/`]);
		execFileSync("docker", [
			"cp",
			join(root, "tests", "integration-real", "stack-deploy-client.mjs"),
			`${container}:${CLIENT}`,
		]);
		copyTrpcWs(remote);
		const r = install(`${remote}/a`, "--no-virtio-win");
		if (r.status !== 0)
			throw new Error(`install.sh failed (${r.status}): ${r.err}\n${r.out}`);
		seedImages();
		makeRollbackImages();
		api = new Api();
		api.signIn(r.out, PASSWORD);
		setEnv("NEO_FEATURES", "home,docker,settings");
		sh("systemctl restart neo.service");
		await api.waitHealthy();
		api.login(PASSWORD);
	}, 60 * MINUTES);

	afterAll(() => {
		for (const short of names) {
			const ids = containerIds(short);
			if (ids.length > 0) run(["docker", "rm", "-f", "-v", ...ids]);
		}
		cleanupInnerDocker();
		sh(`rm -rf ${DIR_STACK} ${SHARED} /srv/stacks/neo-t-* /srv/stacks/dbg`);
		sh(`rm -f ${OLD_UNIT}`);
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

	it(
		"an inline busybox stack deploys, its container has the fixed address and the files are private",
		async () => {
			create("inline", web('["httpd", "-f", "-p", "8080"]'), {
				internal: { service: "web", port: 8080 },
			});
			const { rev, job } = await deploy("inline");
			expect(job.state, job.message).toBe("succeeded");
			expect(rev).toBe(1);
			expect(job.steps.map((s) => s.state)).toEqual(Array(8).fill("done"));
			const detail = stackDetail("inline");
			expect(detail.state).toBe("running");
			expect(detail.deployedRev).toBe(1);
			const id = containerIds("inline")[0] ?? "";
			const ip = inspect(
				id,
				'{{(index .NetworkSettings.Networks "neo-proxy").IPAddress}}',
			);
			expect(ip).toBe("172.30.1.1");
			// the host reaches the service through the internal network
			const probe = run([
				"curl",
				"-s",
				"-o",
				"/dev/null",
				"-w",
				"%{http_code}",
				"--max-time",
				"10",
				`http://${ip}:8080/`,
			]);
			expect(probe.out).toMatch(/^[2-4]\d\d$/);
			// no port is published, and the files of the stack are neo's and private
			expect(inspect(id, "{{json .NetworkSettings.Ports}}")).not.toContain(
				"HostPort",
			);
			const files = ok([
				"stat",
				"-c",
				"%a %U %n",
				`${STACKS_STATE}/${detail.id}/override.yaml`,
				`${STACKS_STATE}/${detail.id}/stack.env`,
				`${STACKS_STATE}/${detail.id}/secrets.env`,
			]);
			for (const line of files.trim().split("\n"))
				expect(line).toMatch(/^600 neo /);
			const [r1] = revisions("inline");
			expect(r1?.result).toBe("succeeded");
			expect(r1?.images[0]?.digest).toMatch(/^sha256:[a-f0-9]{64}$/);
		},
		15 * MINUTES,
	);

	it(
		"a directory stack under /srv with a project .env deploys and the .env value reaches the container",
		async () => {
			const local = mkdtempSync(join(tmpdir(), "neo-dirstack-"));
			try {
				writeFileSync(
					join(local, "compose.yaml"),
					web(
						'["sleep", "3600"]',
						"    environment:\n      GREETING: ${GREETING}\n",
					),
				);
				writeFileSync(join(local, ".env"), "GREETING=from-dotenv\n");
				ok(["rm", "-rf", DIR_STACK]);
				ok(["mkdir", "-p", DIR_STACK]);
				execFileSync("docker", [
					"cp",
					`${local}/.`,
					`${container}:${DIR_STACK}`,
				]);
				ok(["chown", "-R", "neo:neo", DIR_STACK]);
			} finally {
				rmSync(local, { recursive: true, force: true });
			}
			api.do("stacks.create", {
				opId: api.opId(),
				name: stackName("dir"),
				source: {
					kind: "directory",
					path: DIR_STACK,
					composeFile: "compose.yaml",
				},
				tags: [],
				description: "",
				env: [],
				internal: null,
				publicHostname: null,
				deploy: false,
			});
			const { jobId, job } = await deploy("dir");
			expect(job.state, job.message).toBe("succeeded");
			// the owner's folder, and Compose limited to it
			expect(jobLog(jobId)).toContain(LIMITED);
			const id = containerIds("dir")[0] ?? "";
			expect(ok(["docker", "exec", id, "printenv", "GREETING"]).trim()).toBe(
				"from-dotenv",
			);
		},
		15 * MINUTES,
	);

	it(
		"the job log streamed by jobs.logTail starts with the command and contains no secret value",
		async () => {
			create(
				"secret",
				web('["sleep", "3600"]', "    environment:\n      TOKEN: ${S}\n"),
			);
			api.do("stacks.env.set", {
				name: stackName("secret"),
				key: "S",
				kind: "secret",
				value: SECRET,
			});
			const { jobId, job } = await deploy("secret");
			expect(job.state, job.message).toBe("succeeded");
			const lines = logTail(jobId);
			expect(lines.length).toBeGreaterThan(3);
			expect(lines[0]).toMatch(/^'docker' 'compose' '--ansi' 'never'/);
			expect(lines.join("\n")).not.toContain(SECRET);
			// the job directory, the revisions and the stack view carry the name of the secret only
			const dir = ok(["bash", "-c", `cat /var/lib/neo/jobs/${jobId}/*`]);
			expect(dir).not.toContain(SECRET);
			expect(JSON.stringify(revisions("secret"))).not.toContain(SECRET);
			expect(JSON.stringify(stackDetail("secret"))).not.toContain(SECRET);
			// the container has it (that is the point of a secret variable), and it is in secrets.env, 0600
			const id = containerIds("secret")[0] ?? "";
			expect(ok(["docker", "exec", id, "printenv", "TOKEN"]).trim()).toBe(
				SECRET,
			);
			const stackId = stackDetail("secret").id;
			expect(
				ok([
					"stat",
					"-c",
					"%a %U",
					`${STACKS_STATE}/${stackId}/secrets.env`,
				]).trim(),
			).toBe("600 neo");
		},
		15 * MINUTES,
	);

	it(
		"a failing healthcheck ends failed with the container's last log lines",
		async () => {
			create(
				"health",
				web(
					'["sh", "-c", "echo boot-failure-marker; sleep 3600"]',
					'    healthcheck:\n      test: ["CMD", "false"]\n      interval: 1s\n      timeout: 1s\n      retries: 2\n',
				),
			);
			const { jobId, job } = await deploy("health");
			expect(job.state).toBe("failed");
			expect(job.message).toMatch(/unhealthy/i);
			const lines = logTail(jobId);
			expect(lines.some((l) => l.startsWith("--- last log lines of"))).toBe(
				true,
			);
			expect(lines).toContain("boot-failure-marker");
			const [r1] = revisions("health");
			expect(r1?.result).toBe("failed");
			expect(stackDetail("health").deployedRev).toBeNull();
		},
		15 * MINUTES,
	);

	it(
		"rollback to r1 restores the old image digest and the old file",
		async () => {
			const compose = (tag: string) =>
				`services:\n  web:\n    image: ${RB_REPO}:${tag}\n    command: ["sleep", "3600"]\n`;
			create("back", compose("v1"));
			const first = await deploy("back");
			expect(first.job.state, first.job.message).toBe("succeeded");
			const image1 = inspect(containerIds("back")[0] ?? "", "{{.Image}}");
			const digest1 = revisions("back")[0]?.images[0]?.digest;
			expect(digest1).toMatch(/^sha256:/);

			const current = api.query<{ sha256: string }>("stacks.compose.get", {
				name: stackName("back"),
			});
			api.do("stacks.compose.save", {
				name: stackName("back"),
				text: compose("v2"),
				baseSha256: current.sha256,
			});
			const second = await deploy("back");
			expect(second.job.state, second.job.message).toBe("succeeded");
			const image2 = inspect(containerIds("back")[0] ?? "", "{{.Image}}");
			expect(image2).not.toBe(image1);

			const back = api.do<{ jobId: string; rev: number }>("stacks.rollback", {
				name: stackName("back"),
				rev: 1,
				opId: api.opId(),
			});
			const job = await api.job(back.jobId, 10 * MINUTES);
			expect(job.state, job.message).toBe("succeeded");
			expect(inspect(containerIds("back")[0] ?? "", "{{.Image}}")).toBe(image1);
			expect(stackDetail("back").deployedRev).toBe(back.rev);
			const stackId = stackDetail("back").id;
			expect(
				ok(["cat", `/srv/stacks/${stackName("back")}/compose.yaml`]),
			).toContain(":v1");
			expect(ok(["cat", `${STACKS_STATE}/${stackId}/override.yaml`])).toContain(
				`@${digest1}`,
			);
		},
		20 * MINUTES,
	);

	it(
		"systemctl restart neo during the Start step: the revision ends succeeded",
		async () => {
			create(
				"restart",
				web(
					'["sh", "-c", "sleep 25; touch /ready; sleep 3600"]',
					'    healthcheck:\n      test: ["CMD", "test", "-f", "/ready"]\n      interval: 2s\n      timeout: 2s\n      retries: 30\n',
				),
			);
			const started = api.do<{ jobId: string; rev: number }>("stacks.deploy", {
				name: stackName("restart"),
				opId: api.opId(),
				acknowledge: [],
			});
			await waitFor(
				"the Start step",
				() => {
					const view = api.query<{ steps: { label: string; state: string }[] }>(
						"jobs.get",
						{ id: started.jobId },
					);
					return (
						view.steps.find((s) => s.label === "Start")?.state === "running"
					);
				},
				3 * MINUTES,
				1000,
			);
			sh("systemctl restart neo.service");
			await api.waitHealthy();
			await sleep(1000);
			const job = await api.job(started.jobId, 10 * MINUTES);
			expect(job.state, job.message).toBe("succeeded");
			await waitFor(
				"the revision to end",
				() => revisions("restart")[0]?.result === "succeeded",
				2 * MINUTES,
				1000,
			);
			expect(stackDetail("restart").deployedRev).toBe(1);
			expect(stackDetail("restart").state).toBe("running");
		},
		20 * MINUTES,
	);

	it(
		"stop, start, restart, down and up work on a deployed stack",
		async () => {
			const act = async (action: string) => {
				const { jobId } = api.do<{ jobId: string }>("stacks.action", {
					name: stackName("inline"),
					action,
					opId: api.opId(),
				});
				const job = await api.job(jobId, 5 * MINUTES);
				expect(job.state, `${action}: ${job.message}`).toBe("succeeded");
			};
			const states = () =>
				containerIds("inline").map((id) => inspect(id, "{{.State.Status}}"));
			await act("stop");
			expect(states()).toEqual(["exited"]);
			await act("start");
			expect(states()).toEqual(["running"]);
			const before = inspect(
				containerIds("inline")[0] ?? "",
				"{{.State.StartedAt}}",
			);
			await sleep(1100);
			await act("restart");
			expect(
				inspect(containerIds("inline")[0] ?? "", "{{.State.StartedAt}}"),
			).not.toBe(before);
			await act("down");
			expect(containerIds("inline")).toEqual([]);
			await act("up");
			expect(states()).toEqual(["running"]);
			expect(stackDetail("inline").deployedRev).toBe(1);
			// G1-3: after the deploy, everything runs from the frozen model plus the override, never the project files
			const stackId = stackDetail("inline").id;
			expect(
				inspect(
					containerIds("inline")[0] ?? "",
					'{{index .Config.Labels "com.docker.compose.project.config_files"}}',
				),
			).toBe(
				`${STACKS_STATE}/${stackId}/frozen.json,${STACKS_STATE}/${stackId}/override.yaml`,
			);
			// ps (the stack view) and the container logs work on the frozen stack
			expect(stackDetail("inline").containerList.map((c) => c.state)).toEqual([
				"running",
			]);
			expect(
				run(["docker", "logs", containerIds("inline")[0] ?? ""]).status,
			).toBe(0);
		},
		15 * MINUTES,
	);

	it(
		"the first deploy of a stack runs from frozen.json and override.yaml, whatever the project file says afterwards",
		async () => {
			create("keep", web('["sleep", "3600"]'));
			const first = await deploy("keep");
			expect(first.job.state, first.job.message).toBe("succeeded");
			const stackId = stackDetail("keep").id;
			const files = inspect(
				containerIds("keep")[0] ?? "",
				'{{index .Config.Labels "com.docker.compose.project.config_files"}}',
			);
			// the deploy ran from the temporary names, renamed over the real ones once up worked
			expect(files).toBe(
				`${STACKS_STATE}/${stackId}/frozen.next.json,${STACKS_STATE}/${stackId}/override.next.yaml`,
			);
			ok(["test", "-f", `${STACKS_STATE}/${stackId}/frozen.json`]);
			expect(
				run(["test", "-e", `${STACKS_STATE}/${stackId}/frozen.next.json`])
					.status,
			).not.toBe(0);
			const frozen = ok(["cat", `${STACKS_STATE}/${stackId}/frozen.json`]);
			// a container with a writable project mount would do this: rewrite compose.yaml
			sh(
				`printf 'services:\\n  web:\\n    image: ${BUSYBOX}\\n    privileged: true\\n' > /srv/stacks/${stackName("keep")}/compose.yaml`,
			);
			const act = async (action: string) => {
				const { jobId } = api.do<{ jobId: string }>("stacks.action", {
					name: stackName("keep"),
					action,
					opId: api.opId(),
				});
				const job = await api.job(jobId, 5 * MINUTES);
				expect(job.state, `${action}: ${job.message}`).toBe("succeeded");
			};
			await act("down");
			await act("up");
			const id = containerIds("keep")[0] ?? "";
			expect(inspect(id, "{{.HostConfig.Privileged}}")).toBe("false");
			expect(ok(["cat", `${STACKS_STATE}/${stackId}/frozen.json`])).toBe(
				frozen,
			);

			// a deploy that fails (an image that is not there) leaves the model and override of the last good one
			const override = ok(["cat", `${STACKS_STATE}/${stackId}/override.yaml`]);
			const current = api.query<{ sha256: string }>("stacks.compose.get", {
				name: stackName("keep"),
			});
			api.do("stacks.compose.save", {
				name: stackName("keep"),
				text: web('["sleep", "3600"]').replace(
					BUSYBOX,
					"neo-t-no-such/image:none",
				),
				baseSha256: current.sha256,
			});
			const second = await deploy("keep");
			expect(second.job.state).toBe("failed");
			expect(ok(["cat", `${STACKS_STATE}/${stackId}/frozen.json`])).toBe(
				frozen,
			);
			expect(ok(["cat", `${STACKS_STATE}/${stackId}/override.yaml`])).toBe(
				override,
			);
			await act("restart");
			expect(inspect(containerIds("keep")[0] ?? "", "{{.State.Status}}")).toBe(
				"running",
			);
		},
		20 * MINUTES,
	);

	it(
		"values Compose reads again at up still reach the container: a secret with an environment source and a bare environment key",
		async () => {
			create(
				"envsrc",
				`services:\n  web:\n    image: ${BUSYBOX}\n    command: ["sleep", "3600"]\n    secrets: [tok]\n    environment:\n      - BARE\nsecrets:\n  tok:\n    environment: TOKSRC\n`,
			);
			api.do("stacks.env.set", {
				name: stackName("envsrc"),
				key: "TOKSRC",
				kind: "secret",
				value: SECRET,
			});
			api.do("stacks.env.set", {
				name: stackName("envsrc"),
				key: "BARE",
				kind: "plain",
				value: "bare-value",
			});
			const { job } = await deploy("envsrc", []);
			expect(job.state, job.message).toBe("succeeded");
			const id = containerIds("envsrc")[0] ?? "";
			expect(ok(["docker", "exec", id, "cat", "/run/secrets/tok"]).trim()).toBe(
				SECRET,
			);
			expect(ok(["docker", "exec", id, "printenv", "BARE"]).trim()).toBe(
				"bare-value",
			);
			// and after an action, which goes through the frozen project
			const { jobId } = api.do<{ jobId: string }>("stacks.action", {
				name: stackName("envsrc"),
				action: "down",
				opId: api.opId(),
			});
			expect((await api.job(jobId, 5 * MINUTES)).state).toBe("succeeded");
			const up = api.do<{ jobId: string }>("stacks.action", {
				name: stackName("envsrc"),
				action: "up",
				opId: api.opId(),
			});
			expect((await api.job(up.jobId, 5 * MINUTES)).state).toBe("succeeded");
			const again = containerIds("envsrc")[0] ?? "";
			expect(
				ok(["docker", "exec", again, "cat", "/run/secrets/tok"]).trim(),
			).toBe(SECRET);
		},
		20 * MINUTES,
	);

	it(
		"delete keeps the volumes unless asked",
		async () => {
			const compose = (name: string) =>
				`services:\n  web:\n    image: ${BUSYBOX}\n    command: ["sleep", "3600"]\n    volumes:\n      - ${name}:/data\nvolumes:\n  ${name}: {}\n`;
			create("vols", compose("data"));
			create("vols2", compose("data"));
			for (const short of ["vols", "vols2"]) {
				const { job } = await deploy(short);
				expect(job.state, job.message).toBe("succeeded");
			}
			const volumes = () => ok(["docker", "volume", "ls", "-q"]).split("\n");
			for (const [short, removeVolumes] of [
				["vols", false],
				["vols2", true],
			] as const) {
				const { jobId } = api.do<{ jobId: string }>("stacks.delete", {
					name: stackName(short),
					confirm: stackName(short),
					removeVolumes,
					removeProjectDir: true,
					opId: api.opId(),
				});
				const job = await api.job(jobId, 5 * MINUTES);
				expect(job.state, job.message).toBe("succeeded");
			}
			expect(volumes()).toContain(`${stackName("vols")}_data`);
			expect(volumes()).not.toContain(`${stackName("vols2")}_data`);
			expect(containerIds("vols")).toEqual([]);
			ok(["docker", "volume", "rm", `${stackName("vols")}_data`]);
		},
		15 * MINUTES,
	);

	// ---- the limit on what Compose may open (docs/stack-files.md) ----

	it("neod itself sets the limit: wall-check says yes twice, verify.sh passes it, Home has nothing to say", () => {
		const out = wallCheck();
		expect(out).toContain("from this shell: yes");
		expect(out).toContain("neod itself:     yes");
		expect(wallItems()).toEqual([]);
		const verify = run(
			["bash", `${remote}/a/neo/install/verify.sh`],
			undefined,
			10 * MINUTES,
		);
		expect(verify.out).toContain(
			"PASS  neod limits what Compose may open (its own answer)",
		);
	});

	it(
		"a build through a link to a shared folder deploys, and runs from that folder by name afterwards",
		async () => {
			const image = `${REGISTRY}/neo-test/plinked:1`;
			const dir = `/srv/stacks/${stackName("linked")}`;
			sh(
				`mkdir -p ${SHARED} && printf 'from-shared\\n' > ${SHARED}/msg.txt && chmod -R a+rX ${SHARED}`,
			);
			create(
				"linked",
				`services:\n  web:\n    build:\n      context: ./app\n      additional_contexts:\n        lib: ./lib\n    image: ${image}\n    command: ["sleep", "3600"]\n`,
			);
			sh(
				`mkdir -p ${dir}/app && printf 'FROM ${BUSYBOX}\\nCOPY --from=lib msg.txt /msg.txt\\n' > ${dir}/app/Dockerfile && ln -s ${SHARED} ${dir}/lib && chown -R -h neo:neo ${dir}`,
			);
			// a link is asked about once, as before
			await deploy("linked");
			const { approval } = api.query<{
				approval: { token: string; risks: string[] } | null;
			}>("stacks.get", { name: stackName("linked") });
			expect(approval?.risks).toEqual(["bind_outside_roots"]);
			const approved = api.do<{ jobId: string }>("stacks.approve", {
				name: stackName("linked"),
				opId: api.opId(),
				acknowledge: approval?.risks ?? [],
				token: approval?.token ?? "",
			});
			const job = await api.job(approved.jobId, 10 * MINUTES);
			expect(job.state, why(approved.jobId, job)).toBe("succeeded");
			const log = jobLog(approved.jobId);
			expect(log).toContain(LIMITED);
			expect(log).toContain(`lib leads to ${SHARED}`);
			const frozen = ok([
				"cat",
				`${STACKS_STATE}/${stackDetail("linked").id}/frozen.json`,
			]);
			expect(frozen).toContain(SHARED);
			expect(frozen).not.toContain(`${dir}/lib`);
			const message = () =>
				ok([
					"docker",
					"exec",
					containerIds("linked")[0] ?? "",
					"cat",
					"/msg.txt",
				]).trim();
			expect(message()).toBe("from-shared");

			// the link now leads to another stack's folder, and the image is gone: the `up` builds it again, from where
			// the deploy judged the link to lead
			sh(`ln -sfn /srv/stacks/${stackName("inline")} ${dir}/lib`);
			for (const action of ["down", "up"] as const) {
				const { jobId } = api.do<{ jobId: string }>("stacks.action", {
					name: stackName("linked"),
					action,
					opId: api.opId(),
				});
				const done = await api.job(jobId, 10 * MINUTES);
				expect(done.state, `${action}: ${why(jobId, done)}`).toBe("succeeded");
				if (action === "down") ok(["docker", "rmi", image]);
			}
			expect(message()).toBe("from-shared");
		},
		30 * MINUTES,
	);

	it(
		"a deploy cancelled in the middle of a build leaves no process of Compose or its builder",
		async () => {
			const dir = `/srv/stacks/${stackName("cancel")}`;
			create(
				"cancel",
				`services:\n  web:\n    build: ./app\n    image: ${REGISTRY}/neo-test/pcancel:1\n`,
			);
			sh(
				`mkdir -p ${dir}/app && printf 'FROM ${BUSYBOX}\\nRUN sleep 617\\n' > ${dir}/app/Dockerfile && chown -R neo:neo ${dir}`,
			);
			const started = api.do<{ jobId: string }>("stacks.deploy", {
				name: stackName("cancel"),
				opId: api.opId(),
				acknowledge: [],
			});
			const clients = () =>
				run([
					"pgrep",
					"-af",
					"docker-compose|docker-buildx|setpriv",
				]).out.trim();
			await waitFor(
				"the build to sleep",
				() => run(["pgrep", "-f", "sleep 617"]).status === 0,
				5 * MINUTES,
				1000,
			);
			expect(clients()).not.toBe("");
			api.do("jobs.cancel", { id: started.jobId });
			const job = await api.job(started.jobId, 5 * MINUTES);
			expect(job.state, why(started.jobId, job, "cancelled")).toBe("cancelled");
			await waitFor(
				"Compose and the builder to be gone",
				() =>
					clients() === "" && run(["pgrep", "-f", "sleep 617"]).status !== 0,
				MINUTES,
				1000,
			);
			expect(stackDetail("cancel").deployedRev).toBeNull();
		},
		20 * MINUTES,
	);

	it(
		"switched off in neo.env: a deploy says so, Home says so, and jobs are not limited",
		async () => {
			setEnv("NEO_COMPOSE_WALL", "off");
			sh("systemctl restart neo.service");
			try {
				await api.waitHealthy();
				const [item] = await waitFor(
					"the Home item",
					() => (wallItems().length > 0 ? wallItems() : undefined),
					2 * MINUTES,
					1000,
				);
				expect(item?.detail).toContain("It is switched off");
				expect(wallCheck()).toContain("It is switched off");
				create("off", web('["sleep", "3600"]'));
				const { jobId, job } = await deploy("off");
				expect(job.state, why(jobId, job)).toBe("succeeded");
				expect(jobLog(jobId)).toContain(
					"Compose runs without its second protection: it is switched off",
				);
				expect(jobLog(jobId)).not.toContain(LIMITED);
			} finally {
				setEnv("NEO_COMPOSE_WALL", "on");
				sh("systemctl restart neo.service");
				await api.waitHealthy();
			}
		},
		15 * MINUTES,
	);

	it(
		"a local build cache written as a relative path lands in the stack's folder",
		async ({ skip }) => {
			// the daemon's own store cannot export a cache unless it is containerd's
			skip(
				!ok(["docker", "info", "--format", "{{.DriverStatus}}"]).includes(
					"io.containerd",
				),
				"the daemon keeps its images itself: no local cache export",
			);
			const dir = `/srv/stacks/${stackName("cache")}`;
			create(
				"cache",
				`services:\n  web:\n    image: ${REGISTRY}/neo-test/pcache:1\n    command: ["sleep", "3600"]\n    build:\n      context: ./app\n      cache_to:\n        - type=local,dest=./cache\n`,
			);
			sh(
				`mkdir -p ${dir}/app && printf 'FROM ${BUSYBOX}\\nRUN echo cached > /made\\n' > ${dir}/app/Dockerfile && chown -R neo:neo ${dir}`,
			);
			const { jobId, job } = await deploy("cache");
			expect(job.state, why(jobId, job)).toBe("succeeded");
			expect(ok(["ls", `${dir}/cache`])).toContain("index.json");
		},
		20 * MINUTES,
	);

	it(
		"this neod with a neo.service that lacks the capset line: Home says why, deploys work and are limited",
		async () => {
			// the unit's system call filter as it was before
			sh(
				`mkdir -p /etc/systemd/system/neo.service.d && printf '[Service]\\nSystemCallFilter=\\nSystemCallFilter=@system-service\\nSystemCallFilter=~@privileged @resources\\n' > ${OLD_UNIT}`,
			);
			sh("systemctl daemon-reload && systemctl restart neo.service");
			try {
				await api.waitHealthy();
				const [item] = await waitFor(
					"the Home item",
					() => (wallItems().length > 0 ? wallItems() : undefined),
					2 * MINUTES,
					1000,
				);
				expect(item?.detail).toContain(
					"The unit neod runs in does not allow it",
				);
				expect(wallCheck()).toContain("neod itself:     no:");
				// the server's own calls (a create reads the file with Compose) work as before; a job has no such filter
				create("oldunit", web('["sleep", "3600"]'));
				const { jobId, job } = await deploy("oldunit");
				expect(job.state, why(jobId, job)).toBe("succeeded");
				expect(jobLog(jobId)).toContain(LIMITED);
			} finally {
				sh(`rm -f ${OLD_UNIT}`);
				sh("systemctl daemon-reload && systemctl restart neo.service");
				await api.waitHealthy();
			}
		},
		15 * MINUTES,
	);
});
