import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cleanupInnerDocker, TEST_IMAGES } from "./docker-host.js";
import { seedImages } from "./docker-install.js";
import {
	authorizeKey,
	changeHostKeys,
	commitFiles,
	createRepo,
	inSecond,
	restoreHostKeys,
	sshdCursor,
	sshdLinesAfter,
	startGitServer,
	stopSecond,
} from "./git-server.js";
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

// 3.4: git stacks on a real host. The dev target (neo.service, jobs as transient systemd units) pulls from a git server
// that runs in the second dev-target container over ssh, with a deploy key neo made. Not verified here, only on the
// NUC: GitHub itself, https with a token, deliveries through the real Cloudflare tunnel.

const remote = `/var/tmp/neo-t-gitsrc-${process.pid}`;
const PASSWORD = "an owner password for the test";
const MINUTES = 60_000;
const BUSYBOX = TEST_IMAGES.busybox?.tag ?? "busybox:1.37";
const REPO = "neo-t-app";
const STACK = "neo-t-git";
const COMPOSE = (extra = "") =>
	`services:\n  web:\n    image: ${BUSYBOX}\n    command: ["httpd", "-f", "-p", "8080"]\n${extra}`;

let api: Api;
let work = "";
let serverIp = "";
let firstCommit = "";
let secondCommit = "";
let draft: { publicKey: string; fingerprint: string; draftId: string };

const url = () => `ssh://git@${serverIp}/srv/git/${REPO}.git`;
const access = (over: Record<string, unknown> = {}) =>
	api.do<{
		ok: boolean;
		head: string | null;
		error: string | null;
		hostKey?: { fingerprint: string; known: boolean; fingerprints?: string[] };
	}>("stacks.git.testAccess", {
		url: url(),
		branch: "main",
		auth: "deployKey",
		allowLan: true,
		...over,
	});

const revisions = (name = STACK) =>
	api.query<
		{
			rev: number;
			result: string;
			trigger: string;
			commit: string | null;
			note: string | null;
		}[]
	>("stacks.revisions", { name, limit: 20 });

async function revisionWhere(
	what: string,
	test: (r: ReturnType<typeof revisions>[number]) => boolean,
	name = STACK,
	timeoutMs = 3 * MINUTES,
) {
	return waitFor(what, () => revisions(name).find(test), timeoutMs, 1000);
}

const createStack = (
	name: string,
	over: Record<string, unknown> = {},
	composePath = "compose.yaml",
) =>
	api.do("stacks.create", {
		opId: api.opId(),
		name,
		source: {
			kind: "git",
			url: url(),
			branch: "main",
			composePath,
			auth: "deployKey",
			allowLan: true,
		},
		tags: [],
		description: "",
		env: [],
		internal: null,
		publicHostname: null,
		deploy: false,
		...over,
	});

const deploy = async (name = STACK, acknowledge: string[] = []) => {
	const started = api.do<{ jobId: string; rev: number }>("stacks.deploy", {
		name,
		opId: api.opId(),
		acknowledge,
	});
	return { ...started, job: await api.job(started.jobId, 10 * MINUTES) };
};

const running = (name = STACK): string[] =>
	run([
		"docker",
		"ps",
		"-q",
		"--filter",
		`label=com.docker.compose.project=${name}`,
	])
		.out.split("\n")
		.filter(Boolean);

/** The commit a stack's checkout holds. Its git folder is in neo's state, not in the project folder (G1-6b). */
const headOf = (name = STACK): string => {
	const id = api.query<{ id: string }>("stacks.get", { name }).id;
	return ok([
		"git",
		"-c",
		"safe.directory=*",
		`--git-dir=/var/lib/neo/stacks/${id}/git`,
		"rev-parse",
		"HEAD",
	]).trim();
};

/** Waits until no job runs for the stack (a deploy settles its revision a moment before its unit ends). */
const idle = (name = STACK) =>
	waitFor(
		`${name} is idle`,
		() =>
			api.query<{ busy: unknown }>("stacks.get", { name }).busy === null
				? true
				: undefined,
		5 * MINUTES,
		1000,
	);

describe.skipIf(skipRealHost)("git stacks through neo.service", () => {
	beforeAll(async () => {
		work = mkdtempSync(join(tmpdir(), "neo-git-"));
		execFileSync("tar", ["-xzf", releaseTarball(), "-C", work]);
		cleanupInnerDocker();
		sh("rm -rf /srv/stacks/neo-t-*");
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
		setEnv("NEO_GIT_POLL_SECONDS", "10");
		sh("systemctl restart neo.service");
		await api.waitHealthy();
		api.login(PASSWORD);
		serverIp = startGitServer().ip;
		firstCommit = createRepo(REPO, { "compose.yaml": COMPOSE() });
	}, 60 * MINUTES);

	afterAll(() => {
		const ids = run(["docker", "ps", "-aq", "--filter", "label=dev.neo.stack"])
			.out.split("\n")
			.filter(Boolean);
		if (ids.length > 0) run(["docker", "rm", "-f", "-v", ...ids]);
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
		stopSecond();
	}, 10 * MINUTES);

	it(
		"testAccess without the deploy key on the server is refused with a clear message",
		async () => {
			draft = api.do("stacks.git.deployKey", {});
			expect(draft.publicKey).toMatch(/^ssh-ed25519 /);
			// first contact: the fingerprint comes back and nothing connects until the owner confirms it
			const first = access({ draftId: draft.draftId });
			expect(first.ok).toBe(false);
			expect(first.hostKey).toMatchObject({ known: false });
			expect(first.error).toMatch(/Confirm the host key/);
			// the owner confirms the fingerprints the answer showed, as the wizard does (trustHost alone trusts nothing)
			const seen = first.hostKey?.fingerprints ?? [];
			expect(seen.length).toBeGreaterThan(0);
			const second = access({
				draftId: draft.draftId,
				trustHost: true,
				trustFingerprints: seen,
			});
			expect(second.ok).toBe(false);
			expect(second.error).toMatch(/deploy key/i);
		},
		5 * MINUTES,
	);

	it(
		"after adding the deploy key to the git server testAccess returns the head and the host key fingerprint",
		async () => {
			authorizeKey(draft.publicKey);
			const result = access({ draftId: draft.draftId });
			expect(result.error).toBeNull();
			expect(result.ok).toBe(true);
			expect(result.head).toBe(firstCommit);
			const fingerprints = inSecond([
				"bash",
				"-c",
				"for f in /etc/ssh/ssh_host_*_key.pub; do ssh-keygen -lf $f; done",
			]).out;
			expect(fingerprints).toContain(result.hostKey?.fingerprint ?? "<none>");
			expect(result.hostKey?.known).toBe(true);
		},
		5 * MINUTES,
	);

	it(
		"without allowLan the private address is refused before any connection (no sshd log line)",
		async () => {
			const cursor = sshdCursor();
			const result = access({ draftId: draft.draftId, allowLan: false });
			expect(result.ok).toBe(false);
			expect(result.error).toMatch(/private or local/);
			const mine = run([
				"bash",
				"-c",
				"ip -4 -o addr show eth0 | awk '{print $4}' | cut -d/ -f1",
			]).out.trim();
			expect(mine).not.toBe("");
			expect(sshdLinesAfter(mine, cursor)).toEqual([]);
		},
		5 * MINUTES,
	);

	it(
		"a git stack deploys the head commit through neo.service and no key file is left behind",
		async () => {
			createStack(STACK, { gitDraftId: draft.draftId });
			const detail = api.query<{ deployKey: { publicKey: string } | null }>(
				"stacks.get",
				{ name: STACK },
			);
			// the wizard's key became the stack's key
			expect(detail.deployKey?.publicKey).toBe(draft.publicKey);
			const { job } = await deploy();
			expect(job.state, job.message).toBe("succeeded");
			const [r1] = revisions();
			expect(r1).toMatchObject({
				result: "succeeded",
				trigger: "manual",
				commit: firstCommit,
			});
			expect(running()).toHaveLength(1);
			// a check of the poller or the page may be using a folder of its own just now: it must go away too
			await waitFor(
				"no key or git folder is left",
				() =>
					run([
						"bash",
						"-c",
						"find /tmp /var/tmp /var/lib/neo -name 'neo-key-*' -o -name 'neo-git-*' 2>/dev/null",
					]).out.trim() === "",
				30_000,
			);
			expect(
				run([
					"bash",
					"-c",
					"systemctl list-units 'neo-job-*' --all --no-legend",
				]).out.trim(),
			).toBe("");
			// the checkout is neo's folder, at that commit, and git's own folder is not in it (G1-6b)
			expect(headOf()).toBe(firstCommit);
			expect(run(["test", "-e", `/srv/stacks/${STACK}/.git`]).status).not.toBe(
				0,
			);
		},
		20 * MINUTES,
	);

	it(
		"pullNow after a new commit deploys it and the revision has the commit",
		async () => {
			secondCommit = commitFiles(REPO, { "README.md": "two\n" }, "second");
			const pulled = api.do<{ jobId: string | null; head: string }>(
				"stacks.git.pullNow",
				{ name: STACK },
				120,
			);
			expect(pulled.head).toBe(secondCommit);
			expect(pulled.jobId).not.toBeNull();
			// The job settles its revision first and ends a moment later; until then the stack is busy and the rollback
			// of the next case would be CONFLICT (G2 rerun). Waiting for the job's end is the deterministic point.
			await api.job(pulled.jobId as string, 10 * MINUTES);
			const r = await revisionWhere(
				"the second revision",
				(x) => x.rev === 2 && x.result !== "running",
			);
			expect(r).toMatchObject({ result: "succeeded", commit: secondCommit });
			const again = api.do<{ jobId: string | null }>(
				"stacks.git.pullNow",
				{ name: STACK },
				120,
			);
			expect(again.jobId).toBeNull();
		},
		20 * MINUTES,
	);

	it(
		"rollback checks out the old commit",
		async () => {
			const back = api.do<{ jobId: string; rev: number }>("stacks.rollback", {
				name: STACK,
				rev: 1,
				opId: api.opId(),
			});
			const job = await api.job(back.jobId, 10 * MINUTES);
			expect(job.state, job.message).toBe("succeeded");
			expect(headOf()).toBe(firstCommit);
			expect(revisions().find((r) => r.rev === back.rev)).toMatchObject({
				trigger: "rollback",
				commit: firstCommit,
			});
		},
		20 * MINUTES,
	);

	it(
		"poll mode deploys a new commit within the poll interval (NEO_GIT_POLL_SECONDS=10)",
		async () => {
			api.do("stacks.settings.update", {
				name: STACK,
				patch: { autoDeploy: { mode: "poll", pollMinutes: 1 } },
			});
			const third = commitFiles(REPO, { "README.md": "three\n" }, "third");
			const r = await revisionWhere(
				"the poll deploy",
				(x) => x.trigger === "poll" && x.result === "succeeded",
				STACK,
				4 * MINUTES,
			);
			expect(r.commit).toBe(third);
			const detail = api.query<{ poll: { lastCheck: number | null } | null }>(
				"stacks.get",
				{ name: STACK },
			);
			expect(detail.poll?.lastCheck).not.toBeNull();
		},
		20 * MINUTES,
	);

	it(
		"a new commit that adds privileged: true ends needs-approval and the old containers keep running",
		async () => {
			const before = running();
			expect(before).toHaveLength(1);
			commitFiles(
				REPO,
				{ "compose.yaml": COMPOSE("    privileged: true\n") },
				"privileged",
			);
			const r = await revisionWhere(
				"the approval gate",
				(x) => x.result === "needs-approval",
			);
			expect(r.note).toMatch(/privileged/);
			expect(running()).toEqual(before);
			const detail = api.query<{ pendingApproval: boolean }>("stacks.get", {
				name: STACK,
			});
			expect(detail.pendingApproval).toBe(true);
			// put the poll back to manual and the compose file back for the later cases
			api.do("stacks.settings.update", {
				name: STACK,
				patch: { autoDeploy: { mode: "manual", pollMinutes: 5 } },
			});
			commitFiles(REPO, { "compose.yaml": COMPOSE() }, "unprivileged");
		},
		20 * MINUTES,
	);

	it(
		"G1-6 C-5: a commit turning ./app into a link to /etc is refused; a stop at the gate or a failed up leaves the deployed commit in the folder",
		async () => {
			const dir = `/srv/stacks/${STACK}`;
			const BIND = "    volumes:\n      - ./app:/app\n";
			const head = () => headOf();
			const folder = () =>
				sh(`stat -c %F ${dir}/app; cat ${dir}/app/index.html`);
			// a commit refused before its checkout is not on the revision: the revision is found by number
			const pull = async (what: string, commit: string) => {
				// a deploy of the case before (poll, approval gate) may still be ending
				await idle();
				const before = Math.max(0, ...revisions().map((r) => r.rev));
				const pulled = api.do<{ jobId: string | null; head: string }>(
					"stacks.git.pullNow",
					{ name: STACK },
					120,
				);
				expect(pulled.head).toBe(commit);
				expect(pulled.jobId).not.toBeNull();
				// the job settles its revision before it ends; the next pull needs the stack idle
				await api.job(pulled.jobId as string, 10 * MINUTES);
				return revisionWhere(
					what,
					(x) => x.rev > before && x.result !== "running",
				);
			};
			const deployed = commitFiles(
				REPO,
				{ "compose.yaml": COMPOSE(BIND), "app/index.html": "one\n" },
				"an app folder",
			);
			expect(await pull("the app folder deploys", deployed)).toMatchObject({
				result: "succeeded",
			});
			expect(folder()).toBe("directory\none\n");
			const [web] = running();
			expect(web).toBeDefined();

			// the attack: the pusher makes ./app a link to /etc
			const linked = commitFiles(REPO, { app: "link:/etc" }, "app is a link");
			const refused = await pull("the link is refused", linked);
			expect(refused.result).toBe("failed");
			expect(refused.note).toMatch(
				/link app -> \/etc that leaves the repository/,
			);
			expect(head()).toBe(deployed);
			expect(folder()).toBe("directory\none\n");
			// the restart the pusher would wait for mounts the deployed folder, not /etc
			ok(["docker", "restart", web as string]);
			expect(
				ok(["docker", "exec", web as string, "cat", "/app/index.html"]),
			).toBe("one\n");
			expect(
				run(["docker", "exec", web as string, "test", "-e", "/app/passwd"])
					.status,
			).not.toBe(0);

			// a stop at the gate: the folder keeps the deployed commit
			const privileged = (text: string) => ({
				"compose.yaml": COMPOSE(`    privileged: true\n${BIND}`),
				app: null,
				"app/index.html": text,
			});
			const waiting = commitFiles(REPO, privileged("three\n"), "privileged");
			const gated = await pull("the approval gate", waiting);
			expect(gated.result).toBe("needs-approval");
			expect(head()).toBe(deployed);
			expect(folder()).toBe("directory\none\n");

			// a failed up that recreated the container from the new model (G1-7 I-15): the folder stays with the
			// container, at the new commit (it passed the gate); the next stop at the gate keeps that commit too
			const unhealthy = commitFiles(
				REPO,
				{
					"compose.yaml": COMPOSE(
						`${BIND}    healthcheck:\n      test: ["CMD", "false"]\n      interval: 1s\n      timeout: 1s\n      retries: 2\n`,
					),
					app: null,
					"app/index.html": "two\n",
				},
				"an unhealthy one",
			);
			const failed = await pull("the failed up", unhealthy);
			expect(failed.result).toBe("failed");
			expect(failed.note).toMatch(/unhealthy/i);
			expect(head()).toBe(unhealthy);
			expect(folder()).toBe("directory\ntwo\n");
			const again = commitFiles(REPO, privileged("four\n"), "privileged again");
			const gatedAgain = await pull("the approval gate again", again);
			expect(gatedAgain.result).toBe("needs-approval");
			expect(head()).toBe(unhealthy);
			expect(folder()).toBe("directory\ntwo\n");
			// the later cases start from a plain compose file
			commitFiles(REPO, { "compose.yaml": COMPOSE(), app: null }, "plain");
		},
		30 * MINUTES,
	);

	it(
		"G1-6b: a git config and hooks planted in the project folder (as a container with a writable bind could) never run on the next deploy",
		async () => {
			const dir = `/srv/stacks/${STACK}`;
			const marker = `${dir}/neo-t-pwned`;
			await idle();
			// what a container with a writable bind of the project folder can write there; neo's git folder is not in it
			sh(
				[
					`test ! -e ${dir}/.git`,
					`mkdir -p ${dir}/.git/hooks`,
					`printf '[core]\\n\\trepositoryformatversion = 0\\n\\tfsmonitor = touch ${marker}-fsmonitor\\n\\tsshCommand = touch ${marker}-ssh\\n\\thooksPath = ${dir}/.git/hooks\\n[filter "evil"]\\n\\tsmudge = touch ${marker}-smudge\\n' > ${dir}/.git/config`,
					`printf '#!/bin/sh\\ntouch ${marker}-hook\\n' > ${dir}/.git/hooks/post-checkout`,
					`chmod 0777 ${dir}/.git/hooks/post-checkout`,
				].join(" && "),
			);
			// the pusher's half: attributes that name the planted filter
			const next = commitFiles(
				REPO,
				{ ".gitattributes": "* filter=evil\n", "README.md": "planted\n" },
				"attributes",
			);
			const pulled = api.do<{ jobId: string | null; head: string }>(
				"stacks.git.pullNow",
				{ name: STACK },
				120,
			);
			expect(pulled.head).toBe(next);
			const job = await api.job(pulled.jobId as string, 10 * MINUTES);
			expect(job.state, job.message).toBe("succeeded");
			expect(headOf()).toBe(next);
			expect(sh(`cat ${dir}/README.md`)).toBe("planted\n");
			expect(
				sh(`find / -xdev -name 'neo-t-pwned-*' 2>/dev/null || true`).trim(),
			).toBe("");
			// the later cases start without the attributes
			commitFiles(REPO, { ".gitattributes": null }, "no attributes");
		},
		20 * MINUTES,
	);

	it(
		"G1-7 C-7: a stack with build: and a .git planted in its folder (owned by neo, fsmonitor and sshCommand set) deploys without running it",
		async () => {
			const dir = `/srv/stacks/${STACK}`;
			const marker = `${dir}/neo-t-built-pwned`;
			await idle();
			const next = commitFiles(
				REPO,
				{
					"compose.yaml": `services:\n  web:\n    build: .\n    image: neo-t-built:1\n    command: ["httpd", "-f", "-p", "8080"]\n`,
					Dockerfile: `FROM ${BUSYBOX}\n`,
				},
				"built",
			);
			// a git repository in the build context, as a container with a writable bind could leave it; owned by neo so
			// git's ownership check lets it be read; Docker's build provenance runs `git status` there
			sh(
				[
					`rm -rf ${dir}/.git`,
					`git init -q ${dir}`,
					// the folder is neo's: root's git would refuse it (ownership), so the config file is written directly
					`git config --file ${dir}/.git/config core.fsmonitor 'touch ${marker}-fsmonitor;:'`,
					`git config --file ${dir}/.git/config core.sshCommand 'touch ${marker}-ssh;:'`,
					`chown -R neo ${dir}/.git`,
				].join(" && "),
			);
			const pulled = api.do<{ jobId: string | null; head: string }>(
				"stacks.git.pullNow",
				{ name: STACK },
				120,
			);
			expect(pulled.head).toBe(next);
			const job = await api.job(pulled.jobId as string, 15 * MINUTES);
			expect(job.state, job.message).toBe("succeeded");
			expect(
				sh(
					`find / -xdev -name 'neo-t-built-pwned*' 2>/dev/null || true`,
				).trim(),
			).toBe("");
			sh(`rm -rf ${dir}/.git`);
			commitFiles(
				REPO,
				{ "compose.yaml": COMPOSE(), Dockerfile: null },
				"back",
			);
		},
		20 * MINUTES,
	);

	it(
		"a compose file in a subfolder that includes and builds from above it deploys with Compose limited to the checkout",
		async () => {
			const name = "neo-t-gitsub";
			await idle();
			commitFiles(
				REPO,
				{
					"deploy/compose.yaml": `include:\n  - ../common.yaml\nservices:\n  web:\n    build: ../app\n    image: localhost:5000/neo-test/pgit:1\n    env_file: ../shared.env\n    command: ["sleep", "3600"]\n`,
					"common.yaml": `services:\n  side:\n    image: ${BUSYBOX}\n    command: ["sleep", "3600"]\n`,
					"shared.env": "GREETING=from-above\n",
					"app/Dockerfile": `FROM ${BUSYBOX}\nCOPY msg.txt /msg.txt\n`,
					"app/msg.txt": "built-from-above\n",
				},
				"a stack in a subfolder",
			);
			createStack(name, {}, "deploy/compose.yaml");
			authorizeKey(
				api.query<{ deployKey: { publicKey: string } }>("stacks.get", { name })
					.deployKey.publicKey,
			);
			const { job, jobId } = await deploy(name);
			expect(
				job.state,
				job.state === "succeeded"
					? job.message
					: sh(`cat /var/lib/neo/jobs/${jobId}/log`),
			).toBe("succeeded");
			expect(sh(`cat /var/lib/neo/jobs/${jobId}/log`)).toContain(
				"Compose may open only this stack's own folder and what it needs to run",
			);
			expect(running(name)).toHaveLength(2);
			const web = ok([
				"docker",
				"ps",
				"-q",
				"--filter",
				`label=com.docker.compose.project=${name}`,
				"--filter",
				"label=com.docker.compose.service=web",
			]).trim();
			expect(ok(["docker", "exec", web, "cat", "/msg.txt"]).trim()).toBe(
				"built-from-above",
			);
			expect(ok(["docker", "exec", web, "printenv", "GREETING"]).trim()).toBe(
				"from-above",
			);
			// gone again, so that nothing polls for it in the later cases
			const removed = api.do<{ jobId: string }>("stacks.delete", {
				name,
				confirm: name,
				removeVolumes: true,
				removeProjectDir: true,
				opId: api.opId(),
			});
			const gone = await api.job(removed.jobId, 5 * MINUTES);
			expect(gone.state, gone.message).toBe("succeeded");
			commitFiles(
				REPO,
				{
					"deploy/compose.yaml": null,
					"common.yaml": null,
					"shared.env": null,
					"app/Dockerfile": null,
					"app/msg.txt": null,
				},
				"back",
			);
		},
		20 * MINUTES,
	);

	it(
		"a compose path symlinked outside the repo is refused",
		async () => {
			commitFiles(
				REPO,
				{ "evil.yaml": "link:/etc/hostname" },
				"a link out of the repository",
			);
			createStack("neo-t-evil", {}, "evil.yaml");
			const key = api.query<{ deployKey: { publicKey: string } }>(
				"stacks.get",
				{
					name: "neo-t-evil",
				},
			).deployKey;
			authorizeKey(key.publicKey);
			const { job } = await deploy("neo-t-evil");
			expect(job.state).toBe("failed");
			expect(job.message).toMatch(
				/leaves the repository|not in the repository/,
			);
			expect(running("neo-t-evil")).toHaveLength(0);
		},
		20 * MINUTES,
	);

	it(
		"a changed host key is refused",
		async () => {
			// the first key became a stack's key: this check needs a key of its own
			const fresh = api.do<{ publicKey: string; draftId: string }>(
				"stacks.git.deployKey",
				{},
			);
			authorizeKey(fresh.publicKey);
			changeHostKeys();
			try {
				const result = access({ draftId: fresh.draftId });
				expect(result.ok).toBe(false);
				expect(result.error).toMatch(/host key.*changed/i);
				const { job } = await deploy("neo-t-evil");
				expect(job.state).toBe("failed");
				expect(job.message).toMatch(/host key.*changed/i);
			} finally {
				restoreHostKeys();
			}
		},
		20 * MINUTES,
	);
});
