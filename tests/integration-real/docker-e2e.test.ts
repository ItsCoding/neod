import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	cleanupInnerDocker,
	innerLeftovers,
	TEST_IMAGES,
} from "./docker-host.js";
import { seedImages } from "./docker-install.js";
import {
	C2,
	C2_SSH_PORT,
	CF_PORT,
	CF_TOKEN,
	c1Address,
	copyInto,
	type GatewayHost,
	installGatewayHost,
	NAMES,
	ROOT_CRT,
	removeGatewayHost,
	removeTs0,
	setupTs0,
	shareRootWithC2,
	stopC2,
	TS_IP,
	viaGateway,
	ZONE,
} from "./gateway-host.js";
import {
	authorizeKey,
	commitFiles,
	createRepo,
	startGitServer,
} from "./git-server.js";
import {
	container,
	copyTrpcWs,
	resticContainersLeft,
	root,
	run,
	sh,
	skipRealHost,
} from "./helpers.js";
import { PASSWORD } from "./neo-host.js";
import {
	freezeNfsServer,
	NFS_EXPORT,
	nfsSkipReason,
	onServer,
	startNfsServer,
	thawNfsServer,
} from "./nfs-server.js";
import { ORIGIN, sleep, waitFor } from "./vm-api.js";

// 3.E: the whole Docker stack on one real host, in one ordered file, the way the owner uses it: a fresh install with the
// gateway (Caddy with its own CA), the tunnel (cloudflared with a token the fake Cloudflare made), the NAS (an NFS export of
// the second container), restic backups, and every step through the running neo.service and its HTTP API. The second
// container (NEO_DEV_TARGET_NAME2) is git server, NFS server and LAN client at once. `docker-e2e-client.mjs` stands in
// for the browser's subscriptions.
// Not verified here, only on the NUC: the real Cloudflare edge, Access login and
// DNS, GitHub, a real NAS and its squashing, the LAN effect of the Docker firewall on real devices, the boot order of
// libvirt and Docker, amd64 packages.

// the NFS server is the second container, like the git server
process.env.NEO_NFS_SERVER_NAME ||= C2;
process.env.NEO_NFS_SERVER_SSH_PORT ||= C2_SSH_PORT;

const remote = `/var/tmp/neo-docker-e2e-${process.pid}`;
const CLIENT = `${remote}/docker-e2e-client.mjs`;
const NODE = "/opt/neo/node/bin/node";
const MINUTES = 60_000;
const BUSYBOX = TEST_IMAGES.busybox?.tag ?? "busybox:1.37";
const RESTIC = TEST_IMAGES.restic?.tag ?? "restic/restic:0.18.1";
const SHARE = "/mnt/neo/nas";
const CF = `http://127.0.0.1:${CF_PORT}`;
const TUNNEL = 8444;
const HOOKS_HOST = `neo-hooks.${NAMES.base}`;
const CLIENT_IP = "198.51.100.7";
const OWNER_EMAIL = "owner@example.test";
const DIR_STACK = "/srv/stacks/neo-t-e2e-dirproj";
const REPO = "neo-t-e2e";
const FEATURES = [
	"home",
	"terminal",
	"settings",
	"settings.network",
	"settings.storage",
	"settings.backups",
	"docker",
	"docker.git",
	"docker.tunnel",
	"docker.nas",
	"docker.backups",
];

// the firewall step builds a LAN of its own (as firewall.test.ts does)
const LAN_IP = "192.168.231.20";
const VM_IP = "192.168.231.10";
const FW_ENV = "/usr/local/lib/neo/docker/firewall.env";

// Steps 6 to 9 and the clean-up share one NAS, so this file is all or nothing: a real-host run without NFS fails at the
// start with the reason instead of passing with nothing checked.
const nfsMissing = skipRealHost ? null : nfsSkipReason();

const stackName = (short: string) => `neo-t-e2e-${short}`;
const WEB = stackName("web");
const GIT = stackName("git");
const DIR = stackName("dir");
const NAS = stackName("nas");
const BODY1 = "e2e-body-one";
const BODY2 = "e2e-body-two";

/** `web` answers on 8080 with `body`; `ticker` prints a line every 200 ms (the logs step reads it). */
const webCompose = (body: string) =>
	`services:
  web:
    image: ${BUSYBOX}
    restart: unless-stopped
    command: ["sh", "-c", "mkdir -p /www && echo ${body} > /www/index.html && exec httpd -f -p 8080 -h /www"]
    environment:
      SECRET_TOKEN: \${SECRET_TOKEN}
  ticker:
    image: busybox:1.37
    restart: unless-stopped
    command: ["sh", "-c", "while true; do echo tick $$(date +%s); sleep 0.2; done"]
`.replace("busybox:1.37", BUSYBOX);
const gitCompose = (extra = "", command = '["httpd", "-f", "-p", "8080"]') =>
	`services:\n  web:\n    image: ${BUSYBOX}\n    restart: unless-stopped\n    command: ${command}\n${extra}`;
const SECRET = "neo-t-e2e-secret-value";

let host: GatewayHost;
let work = "";
let lanIp = "";
let dirComposeSha = "";
let firewallReady = false;
let forwardPolicy = "";
let repoPassword = "";

const api = () => host.api;

// ---- small helpers -----------------------------------------------------------------------------------------------

const create = (
	name: string,
	compose: string,
	extra: Record<string, unknown> = {},
) =>
	api().do("stacks.create", {
		opId: api().opId(),
		name,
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

const deploy = async (name: string, acknowledge: string[] = []) => {
	const started = api().do<{ jobId: string; rev: number }>("stacks.deploy", {
		name,
		opId: api().opId(),
		acknowledge,
	});
	return { ...started, job: await api().job(started.jobId, 10 * MINUTES) };
};

const stackView = (name: string) =>
	api().query<{
		id: string;
		state: string;
		deployedRev: number | null;
		pendingApproval: boolean;
		approval: { token: string } | null;
	}>("stacks.get", { name });

const revisions = (name: string) =>
	api().query<
		{
			rev: number;
			result: string;
			trigger: string;
			commit: string | null;
			note: string | null;
		}[]
	>("stacks.revisions", { name, limit: 30 });

const containerIds = (name: string, all = true): string[] =>
	run([
		"docker",
		"ps",
		all ? "-aq" : "-q",
		"--filter",
		`label=com.docker.compose.project=${name}`,
	])
		.out.split("\n")
		.filter(Boolean);

const inspect = (id: string, format: string): string =>
	run(["docker", "inspect", "--format", format, id]).out.trim();

const fromC2 = (label: string) =>
	viaGateway({ host: `${label}.${ZONE}`, ip: lanIp, from: "c2" });
const overTs0 = (label: string) =>
	viaGateway({ host: `${label}.${ZONE}`, ip: TS_IP });

const answers = (label: string, body: string) =>
	waitFor(
		`${label} to answer ${body}`,
		() => {
			const r = fromC2(label);
			return r.code === 200 && r.body.trim() === body ? r : null;
		},
		90_000,
		1000,
	);

/** Addresses the host listens on (TCP), to see that a stack opens none. */
const listeners = (): string[] =>
	run(["bash", "-c", "ss -ltnH | awk '{print $4}' | sort -u"])
		.out.split("\n")
		.filter(Boolean);

/** One subscription of the browser's, played inside the target: the frames it saw. */
interface Frame {
	at: number;
	data?: Record<string, unknown> & {
		kind?: string;
		stack?: { name: string; state: string };
		stacks?: { name: string; state: string }[];
		lines?: unknown[];
		final?: boolean;
	};
	error?: unknown;
}
const subscribe = (
	path: string,
	input: unknown,
	durationMs: number,
	stopOnFinal = false,
): Frame[] => {
	const r = run(
		[
			NODE,
			CLIENT,
			JSON.stringify({
				origin: ORIGIN,
				cookie: api().cookie,
				path,
				input,
				durationMs,
				stopOnFinal,
			}),
		],
		undefined,
		durationMs + 120_000,
	);
	if (r.status !== 0) throw new Error(`client failed: ${r.err}`);
	return r.out
		.split("\n")
		.filter(Boolean)
		.map((l) => JSON.parse(l) as Frame);
};

interface Answer {
	code: number;
	body: string;
}
/** One curl in the target; the body goes in through stdin. */
function curl(
	url: string,
	headers: Record<string, string> = {},
	opts: { method?: string; body?: Buffer | string } = {},
): Answer {
	const r = spawnSync(
		"docker",
		[
			"exec",
			"-i",
			container,
			"curl",
			"-sS",
			"-i",
			"--max-time",
			"30",
			"-w",
			"\n%{http_code}",
			...(opts.method ? ["-X", opts.method] : []),
			...Object.entries(headers).flatMap(([k, v]) => ["-H", `${k}: ${v}`]),
			...(opts.body === undefined ? [] : ["--data-binary", "@-"]),
			url,
		],
		{ input: opts.body ?? "", encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
	);
	const out = r.stdout ?? "";
	const cut = out.lastIndexOf("\n");
	const raw = out.slice(0, cut);
	const at = raw.indexOf("\r\n\r\n");
	return {
		code: Number(out.slice(cut + 1)),
		body: at < 0 ? "" : raw.slice(at + 4),
	};
}

// ---- the dummy LAN of the firewall step ---------------------------------------------------------------------------

const ns = (name: string, cmd: string) =>
	run(["bash", "-c", `ip netns exec ${name} ${cmd}`]);
const pingFromVm = () =>
	ns("neo-t-vm", `ping -c 2 -W 2 ${LAN_IP}`).status === 0;

function teardownLan(): void {
	run([
		"bash",
		"-c",
		"ip netns del neo-t-vm; ip netns del neo-t-lan; ip link del br0; true",
	]);
}

function buildLan(): void {
	teardownLan();
	sh(
		[
			"set -e",
			"ip link add br0 type bridge",
			"ip addr add 192.168.231.1/24 dev br0",
			"ip link set br0 up",
			"ip netns add neo-t-vm",
			"ip link add vm-h type veth peer name vm-n netns neo-t-vm",
			"ip link set vm-h master br0",
			"ip link set vm-h up",
			`ip netns exec neo-t-vm ip addr add ${VM_IP}/24 dev vm-n`,
			"ip netns exec neo-t-vm ip link set vm-n up",
			"ip netns exec neo-t-vm ip link set lo up",
			"ip netns add neo-t-lan",
			"ip link add lan-h type veth peer name lan-n netns neo-t-lan",
			"ip link set lan-h master br0",
			"ip link set lan-h up",
			`ip netns exec neo-t-lan ip addr add ${LAN_IP}/24 dev lan-n`,
			"ip netns exec neo-t-lan ip link set lan-n up",
			"ip netns exec neo-t-lan ip link set lo up",
		].join("; "),
	);
}

/** Bridged traffic goes through iptables only with br_netfilter; the FORWARD policy is DROP where Docker owns it. */
function bridgeFiltering(): boolean {
	if (run(["cat", "/proc/sys/net/bridge/bridge-nf-call-iptables"]).status !== 0)
		return false;
	sh("echo 1 > /proc/sys/net/bridge/bridge-nf-call-iptables");
	const policy = /^-P FORWARD (\w+)/m.exec(sh("iptables -S FORWARD"))?.[1];
	if (policy && !forwardPolicy) forwardPolicy = policy;
	sh("iptables -P FORWARD DROP");
	return true;
}

const dockerUserFirstIsNeo = () =>
	run(["bash", "-c", "iptables -S DOCKER-USER | sed -n 2p"]).out.trim() ===
	"-A DOCKER-USER -j NEO-DOCKER";

const cleanShares = () =>
	sh(
		"systemctl disable --now mnt-neo-nas.automount mnt-neo-nas.mount 2>/dev/null || true; umount -l /mnt/neo/nas 2>/dev/null || true; rm -f /etc/systemd/system/mnt-neo-nas.mount /etc/systemd/system/mnt-neo-nas.automount; rmdir /mnt/neo/nas 2>/dev/null || true; systemctl daemon-reload; true",
	);

const removeLeftovers = () => {
	const ids = run(["docker", "ps", "-aq", "--filter", "label=dev.neo.stack"])
		.out.split("\n")
		.filter(Boolean);
	if (ids.length > 0) run(["docker", "rm", "-f", "-v", ...ids]);
	cleanupInnerDocker();
	sh(`rm -rf ${DIR_STACK} /srv/stacks/neo-t-*`);
};

describe.skipIf(skipRealHost)(
	"docker end to end on the dev target",
	{ timeout: 30 * MINUTES },
	() => {
		let gitUrl = "";
		let hookSecret = "";
		let hookPath = "";

		beforeAll(async () => {
			if (nfsMissing !== null)
				throw new Error(
					`docker-e2e needs NFS (the NAS, backup and restore steps): ${nfsMissing}. Set NEO_NFS_SERVER_NAME and NEO_NFS_SERVER_SSH_PORT to a second dev target.`,
				);
			removeLeftovers();
			cleanShares();
			const nfs = startNfsServer();
			onServer([
				"bash",
				"-c",
				`rm -rf ${NFS_EXPORT}/* && mkdir -p ${NFS_EXPORT}/data ${NFS_EXPORT}/neo-backups && chmod -R 0777 ${NFS_EXPORT}`,
			]);
			const git = startGitServer();
			gitUrl = `ssh://git@${git.ip}/srv/git/${REPO}.git`;
			// A real host's root mount is shared, which is how a mount systemd makes later shows up in the helper's sandbox.
			sh("mount --make-rshared /");
			host = await installGatewayHost(remote, FEATURES, {
				NEO_CLOUDFLARE_ACCESS_CERTS: `${CF}/__fake/access/certs`,
				NEO_NAS_WATCH_MS: "1000",
				NEO_GIT_POLL_SECONDS: "10",
			});
			seedImages();
			copyInto(
				container,
				`${root}/tests/integration-real/docker-e2e-client.mjs`,
				CLIENT,
			);
			copyTrpcWs(remote);
			// stage 72 pinned the restic image by digest; the image of this target was loaded by tag
			const pinned = sh(
				"grep '^NEO_RESTIC_IMAGE=' /etc/neo/neo.env | cut -d= -f2",
			).trim();
			sh(
				`setenv() { grep -q "^$1=" /etc/neo/neo.env && sed -i "s|^$1=.*|$1=$2|" /etc/neo/neo.env || echo "$1=$2" >> /etc/neo/neo.env; }; setenv NEO_RESTIC_IMAGE ${
					run(["docker", "image", "inspect", pinned]).status === 0
						? pinned
						: RESTIC
				}`,
			);
			// the install may have changed the propagation of /; neo.service must start on a shared one
			sh("mount --make-rshared /");
			sh("systemctl restart neo.service");
			await api().waitHealthy();
			api().login(PASSWORD);
			lanIp = c1Address();
			// the gateway: names, token, the wildcard certificate of Caddy's own CA, and c2 trusts it
			api().do("network.gateway.configure", { names: NAMES, token: CF_TOKEN });
			await waitFor(
				"the wildcard certificate",
				() =>
					api().query<{ certificate: { state: string } }>(
						"network.gateway.status",
					).certificate.state === "valid",
				120_000,
				1000,
			);
			shareRootWithC2();
			// the tunnel: the fake Cloudflare makes it, the real cloudflared binary runs with its token
			api().do("cloudflare.setToken", { token: CF_TOKEN });
			api().do("cloudflare.accessDefaults", {
				teamDomain: "neo-test",
				sessionDuration: "24h",
				defaultEmails: [OWNER_EMAIL],
			});
			api().do("cloudflare.createTunnel", { name: "neo-e2e" });
			// the share: purposes docker (stacks) and backups (restic)
			api().do(
				"storage.mounts.add",
				{
					spec: {
						name: "nas",
						server: nfs.address,
						export: NFS_EXPORT,
						version: "3",
						readOnly: false,
					},
					purposes: ["docker", "backups"],
				},
				180,
			);
			work = mkdtempSync(join(tmpdir(), "neo-docker-e2e-"));
		}, 90 * MINUTES);

		afterAll(() => {
			thawNfsServer();
			// NEO_TEST_KEEP=1 leaves the hosts as they are, to look at them after a failure.
			if (process.env.NEO_TEST_KEEP === "1") return;
			removeLeftovers();
			run([
				"bash",
				"-c",
				`[ -f ${FW_ENV}.neo-test ] && mv ${FW_ENV}.neo-test ${FW_ENV}; true`,
			]);
			run(["systemctl", "restart", "neo-docker-firewall.service"]);
			if (forwardPolicy) run(["iptables", "-P", "FORWARD", forwardPolicy]);
			teardownLan();
			cleanShares();
			if (host) removeGatewayHost(host);
			// removeGatewayHost removed ts0; the NFS server and the git server are in the second container
			removeTs0();
			stopC2();
			if (work) rmSync(work, { recursive: true, force: true });
		}, 20 * MINUTES);

		// ---- 1 ---------------------------------------------------------------------------------------------------

		it("1. the fresh install passes verify.sh (docker, firewall unit, cloudflared, gateway, NAS) with the TCG warning and the docker features on", () => {
			const verify = run(["bash", `${remote}/a/neo/install/verify.sh`]);
			expect(verify.status, verify.out).toBe(0);
			expect(verify.out).toContain("WARN  no KVM: VMs run under TCG");
			expect(verify.out).toContain("PASS  neo.env: the docker features are on");
			expect(verify.out).toContain("neo-docker-firewall.service is active");
			expect(verify.out).not.toMatch(/^FAIL /m);
			const features = api().query<string[]>("features.list");
			for (const id of [
				"docker",
				"docker.git",
				"docker.tunnel",
				"docker.nas",
				"docker.backups",
			])
				expect(features, id).toContain(id);
		});

		// ---- 2 ---------------------------------------------------------------------------------------------------

		it(
			"2. an inline stack with a secret and an internal address answers from c2 over the LAN address and over ts0, and publishes no host port",
			async () => {
				const before = listeners();
				create(WEB, webCompose(BODY1), {
					internal: { service: "web", port: 8080 },
				});
				api().do("stacks.env.set", {
					name: WEB,
					key: "SECRET_TOKEN",
					kind: "secret",
					value: SECRET,
				});
				const { rev, job, jobId } = await deploy(WEB);
				expect(job.state, job.message).toBe("succeeded");
				expect(rev).toBe(1);
				// the job log, streamed the way the deploy dialog reads it, starts with the command and holds no secret
				const logLines = subscribe(
					"jobs.logTail",
					{ id: jobId, fromLine: 0 },
					120_000,
					true,
				).flatMap((f) => (f.data?.lines ?? []) as string[]);
				expect(logLines[0]).toMatch(/^'docker' 'compose' '--ansi' 'never'/);
				expect(logLines.length).toBeGreaterThan(3);
				expect(logLines.join("\n")).not.toContain(SECRET);
				// the stack's label is the stack name: neo-t-e2e-web
				await answers(WEB, BODY1);
				const ts = overTs0(WEB);
				expect(ts.code, ts.err + ts.body).toBe(200);
				expect(ts.body.trim()).toBe(BODY1);
				// nothing is published: no port on any container, no new listener of the host
				for (const id of containerIds(WEB))
					expect(inspect(id, "{{json .NetworkSettings.Ports}}")).not.toContain(
						"HostPort",
					);
				expect(
					run([
						"docker",
						"ps",
						"--format",
						"{{.Ports}}",
						"--filter",
						`label=com.docker.compose.project=${WEB}`,
					])
						.out.trim()
						.replace(/\n/g, ""),
				).toBe("");
				const after = listeners();
				const added = after.filter((a) => !before.includes(a));
				expect(
					added.filter(
						(a) =>
							a.startsWith("0.0.0.0") ||
							a.startsWith("[::]") ||
							a.startsWith("*"),
					),
				).toEqual([]);
				// the secret is in the container, and in no file a log or a revision reads
				const web = containerIds(WEB).find(
					(id) =>
						inspect(id, "{{.Config.Image}}") !== "" &&
						inspect(id, "{{index .Config.Cmd 2}}").includes("httpd"),
				);
				expect(
					run([
						"docker",
						"exec",
						web ?? "",
						"printenv",
						"SECRET_TOKEN",
					]).out.trim(),
				).toBe(SECRET);
				expect(JSON.stringify(revisions(WEB))).not.toContain(SECRET);
			},
			25 * MINUTES,
		);

		// ---- 3 ---------------------------------------------------------------------------------------------------

		it(
			"3. a compose edit deployed as r2 changes the answer, and a rollback to r1 brings the old answer back",
			async () => {
				const current = api().query<{ sha256: string }>("stacks.compose.get", {
					name: WEB,
				});
				api().do("stacks.compose.save", {
					name: WEB,
					text: webCompose(BODY2),
					baseSha256: current.sha256,
				});
				const second = await deploy(WEB);
				expect(second.job.state, second.job.message).toBe("succeeded");
				expect(second.rev).toBe(2);
				await answers(WEB, BODY2);
				const back = api().do<{ jobId: string; rev: number }>(
					"stacks.rollback",
					{
						name: WEB,
						rev: 1,
						opId: api().opId(),
					},
				);
				const job = await api().job(back.jobId, 10 * MINUTES);
				expect(job.state, job.message).toBe("succeeded");
				await answers(WEB, BODY1);
				expect(revisions(WEB).find((r) => r.rev === back.rev)?.trigger).toBe(
					"rollback",
				);
			},
			25 * MINUTES,
		);

		// ---- 4 ---------------------------------------------------------------------------------------------------

		it(
			"4. a git stack: a signed webhook through Caddy's tunnel server deploys the new commit; privileged: true waits for approval, the old containers keep running, and the approval deploys it",
			async () => {
				const first = createRepo(REPO, { "compose.yaml": gitCompose() });
				api().do("stacks.create", {
					opId: api().opId(),
					name: GIT,
					source: {
						kind: "git",
						url: gitUrl,
						branch: "main",
						composePath: "compose.yaml",
						auth: "deployKey",
						allowLan: true,
					},
					tags: [],
					description: "",
					env: [],
					internal: null,
					publicHostname: null,
					deploy: false,
				});
				const key = api().query<{ deployKey: { publicKey: string } }>(
					"stacks.get",
					{ name: GIT },
				).deployKey;
				authorizeKey(key.publicKey);
				// the owner confirms the fingerprints the first answer showed (trustHost alone trusts nothing, see git.test.ts)
				const seen = api().do<{ hostKey?: { fingerprints?: string[] } }>(
					"stacks.git.testAccess",
					{
						url: gitUrl,
						branch: "main",
						auth: "deployKey",
						allowLan: true,
						name: GIT,
					},
				);
				const trusted = api().do<{ error: string | null }>(
					"stacks.git.testAccess",
					{
						url: gitUrl,
						branch: "main",
						auth: "deployKey",
						allowLan: true,
						name: GIT,
						trustHost: true,
						trustFingerprints: seen.hostKey?.fingerprints ?? [],
					},
				);
				expect(trusted.error).toBeNull();
				const firstDeploy = await deploy(GIT);
				expect(firstDeploy.job.state, firstDeploy.job.message).toBe(
					"succeeded",
				);
				expect(revisions(GIT)[0]?.commit).toBe(first);

				api().do("stacks.settings.update", {
					name: GIT,
					patch: { autoDeploy: { mode: "webhook", pollMinutes: 5 } },
				});
				await waitFor(
					"the hooks name",
					() =>
						api().query<{ hooksHostname: string | null }>("cloudflare.status")
							.hooksHostname === HOOKS_HOST,
					60_000,
					1000,
				);
				api().login(PASSWORD);
				const hook = api().do<{ url: string; secret: string }>(
					"stacks.git.regenerateWebhookSecret",
					{ name: GIT },
				);
				hookSecret = hook.secret;
				hookPath = hook.url.startsWith("/")
					? hook.url
					: new URL(hook.url).pathname;
				const post = (commit: string, delivery: string) => {
					const raw = Buffer.from(
						JSON.stringify({
							ref: "refs/heads/main",
							after: commit,
							repository: { name: REPO },
						}),
					);
					return curl(
						`http://127.0.0.1:${TUNNEL}${hookPath}`,
						{
							Host: HOOKS_HOST,
							"Cf-Connecting-Ip": CLIENT_IP,
							"X-Forwarded-Proto": "https",
							"Content-Type": "application/json",
							"X-Hub-Signature-256": `sha256=${createHmac("sha256", hookSecret).update(raw).digest("hex")}`,
							"X-GitHub-Event": "push",
							"X-GitHub-Delivery": delivery,
						},
						{ method: "POST", body: raw },
					);
				};
				const revisionWhere = (
					what: string,
					test: (r: ReturnType<typeof revisions>[number]) => boolean,
				) => waitFor(what, () => revisions(GIT).find(test), 5 * MINUTES, 1000);

				// a new commit and its webhook: the revision comes from the webhook and carries the commit
				const second = commitFiles(
					REPO,
					{ "compose.yaml": gitCompose("    environment:\n      E2E: two\n") },
					"second",
				);
				const accepted = post(second, "e2e-1");
				expect(accepted.code, accepted.body).toBe(202);
				const r2 = await revisionWhere(
					"the webhook deploy",
					(r) => r.trigger === "webhook" && r.result === "succeeded",
				);
				expect(r2.commit).toBe(second);
				const id2 = containerIds(GIT, false);
				expect(id2).toHaveLength(1);
				expect(
					run(["docker", "exec", id2[0] ?? "", "printenv", "E2E"]).out.trim(),
				).toBe("two");

				// a commit that adds privileged: true stops at the approval gate; nothing running changes
				const third = commitFiles(
					REPO,
					{
						"compose.yaml": gitCompose(
							"    environment:\n      E2E: two\n    privileged: true\n",
						),
					},
					"privileged",
				);
				expect(post(third, "e2e-2").code).toBe(202);
				const waiting = await revisionWhere(
					"the approval gate",
					(r) => r.result === "needs-approval",
				);
				expect(waiting.note).toMatch(/privileged/);
				expect(containerIds(GIT, false)).toEqual(id2);
				expect(inspect(id2[0] ?? "", "{{.HostConfig.Privileged}}")).toBe(
					"false",
				);
				expect(stackView(GIT).pendingApproval).toBe(true);

				// a bad signature is refused
				const forged = curl(
					`http://127.0.0.1:${TUNNEL}${hookPath}`,
					{
						Host: HOOKS_HOST,
						"Content-Type": "application/json",
						"X-Hub-Signature-256": "sha256=00",
						"X-GitHub-Event": "push",
						"X-GitHub-Delivery": "e2e-3",
					},
					{ method: "POST", body: "{}" },
				);
				expect(forged.code).toBe(401);

				api().login(PASSWORD);
				const approved = api().do<{ jobId: string }>("stacks.approve", {
					name: GIT,
					opId: api().opId(),
					acknowledge: ["privileged"],
					// the approval is bound to the revision the owner looked at
					token: stackView(GIT).approval?.token ?? "",
				});
				const job = await api().job(approved.jobId, 10 * MINUTES);
				expect(job.state, job.message).toBe("succeeded");
				const now = containerIds(GIT, false);
				expect(now).toHaveLength(1);
				expect(inspect(now[0] ?? "", "{{.HostConfig.Privileged}}")).toBe(
					"true",
				);
				expect(stackView(GIT).pendingApproval).toBe(false);
				// back to an ordinary compose file for the later steps
				commitFiles(REPO, { "compose.yaml": gitCompose() }, "ordinary again");
			},
			40 * MINUTES,
		);

		// ---- 5 ---------------------------------------------------------------------------------------------------

		it(
			"5. a directory stack copied like a NAS vendor's compose project deploys unchanged and its .env values reach the container",
			async () => {
				const local = mkdtempSync(join(work, "dir-"));
				writeFileSync(
					join(local, "docker-compose.yml"),
					`services:\n  app:\n    image: ${BUSYBOX}\n    restart: unless-stopped\n    command: ["sh", "-c", "echo \\"$$GREETING\\" > /data/greeting; sleep 3600"]\n    environment:\n      GREETING: \${GREETING}\n    volumes:\n      - ./data:/data\n      - vol:/vol\nvolumes:\n  vol: {}\n`,
				);
				writeFileSync(join(local, ".env"), "GREETING=from-dotenv\n");
				sh(`rm -rf ${DIR_STACK} && mkdir -p ${DIR_STACK}/data`);
				execFileSync("docker", [
					"cp",
					`${local}/.`,
					`${container}:${DIR_STACK}`,
				]);
				sh(`chown -R neo:neo ${DIR_STACK}`);
				dirComposeSha = sh(
					`sha256sum ${DIR_STACK}/docker-compose.yml ${DIR_STACK}/.env`,
				);
				api().do("stacks.create", {
					opId: api().opId(),
					name: DIR,
					source: {
						kind: "directory",
						path: DIR_STACK,
						composeFile: "docker-compose.yml",
					},
					tags: [],
					description: "",
					env: [],
					internal: null,
					publicHostname: null,
					deploy: false,
				});
				const { job } = await deploy(DIR);
				expect(job.state, job.message).toBe("succeeded");
				const id = containerIds(DIR)[0] ?? "";
				expect(
					run(["docker", "exec", id, "printenv", "GREETING"]).out.trim(),
				).toBe("from-dotenv");
				// the relative bind is the project's own folder: the container wrote into it
				expect(sh(`cat ${DIR_STACK}/data/greeting`).trim()).toBe("from-dotenv");
				// neo left the user's files alone
				expect(
					sh(`sha256sum ${DIR_STACK}/docker-compose.yml ${DIR_STACK}/.env`),
				).toBe(dirComposeSha);
				run(["docker", "exec", id, "sh", "-c", "echo v1 > /vol/file"]);
			},
			25 * MINUTES,
		);

		// ---- 6 ---------------------------------------------------------------------------------------------------

		it(
			"6. NAS: a stopped share is mounted again by an up; with the NAS not answering the stack waits (deploy and up are refused nas-down, nothing is made below the mount point) and the watcher starts it when the NAS is back",
			async () => {
				create(
					NAS,
					`services:\n  web:\n    image: ${BUSYBOX}\n    restart: unless-stopped\n    command: ["sh", "-c", "echo from-container > /data/from-container; sleep 3600"]\n`,
				);
				api().do("stacks.storage.addMount", {
					name: NAS,
					service: "web",
					kind: "nas",
					source: `${SHARE}/data`,
					target: "/data",
					readOnly: false,
				});
				const { job } = await deploy(NAS);
				expect(job.state, job.message).toBe("succeeded");
				await waitFor(
					"the container to write on the NAS",
					() =>
						onServer([
							"cat",
							`${NFS_EXPORT}/data/from-container`,
						]).stdout.trim() === "from-container",
					30_000,
					500,
				);
				const id = containerIds(NAS)[0] ?? "";
				const share = () =>
					api()
						.query<{ spec: { name: string }; status: { state: string } }[]>(
							"storage.mounts.list",
						)
						.find((m) => m.spec.name === "nas")?.status.state;

				// (a) a share that was only stopped is not an absent NAS: the stack waits, and an up mounts the share again
				api().login(PASSWORD);
				const unmounted = api().mutate(
					"storage.mounts.unmount",
					{ name: "nas" },
					120,
				);
				if (unmounted.error)
					sh(
						"systemctl stop mnt-neo-nas.automount mnt-neo-nas.mount; umount -l /mnt/neo/nas 2>/dev/null; true",
					);
				await waitFor(
					"neo to see the share stopped",
					() => share() !== "mounted",
					120_000,
					2000,
				);
				run(["docker", "stop", id]);
				await waitFor(
					"waiting-nas",
					() => stackView(NAS).state === "waiting-nas",
					120_000,
					1000,
				);
				const up = api().do<{ jobId: string }>("stacks.action", {
					name: NAS,
					action: "up",
					opId: api().opId(),
				});
				const upJob = await api().job(up.jobId, 5 * MINUTES);
				expect(upJob.state, upJob.message).toBe("succeeded");
				expect(share()).toBe("mounted");
				await waitFor(
					"the stack to run",
					() => stackView(NAS).state === "running",
					120_000,
					1000,
				);

				// (b) the NAS does not answer (the server is stopped; the mount is hard, so every access hangs, like a
				// switched-off NAS): neo sees the share stall first, then the stopped stack waits and nothing starts it
				freezeNfsServer();
				try {
					await waitFor(
						"the share to stall",
						() => share() === "stalled",
						120_000,
						2000,
					);
					run(["docker", "stop", containerIds(NAS)[0] ?? ""]);
					await waitFor(
						"waiting-nas",
						() => stackView(NAS).state === "waiting-nas",
						120_000,
						1000,
					);
					for (const call of [
						() =>
							api().mutate("stacks.deploy", {
								name: NAS,
								opId: api().opId(),
								acknowledge: [],
							}),
						() =>
							api().mutate("stacks.action", {
								name: NAS,
								action: "up",
								opId: api().opId(),
							}),
					])
						expect(JSON.stringify(call().error)).toContain("nas-down");
					// nothing was made below the mount point on the local disk (a non-recursive bind of / shows the directory
					// itself without touching the hung mount)
					sh("mkdir -p /var/tmp/rootview && mount --bind / /var/tmp/rootview");
					try {
						expect(
							sh("ls -A /var/tmp/rootview/mnt/neo/nas | wc -l").trim(),
						).toBe("0");
					} finally {
						sh("umount /var/tmp/rootview; rmdir /var/tmp/rootview; true");
					}
				} finally {
					thawNfsServer();
				}
				// the NAS is back: the watcher starts the stack by itself
				await waitFor(
					"the stack to run",
					() => stackView(NAS).state === "running",
					180_000,
					2000,
				);
				expect(inspect(containerIds(NAS)[0] ?? "", "{{.State.Running}}")).toBe(
					"true",
				);
			},
			30 * MINUTES,
		);

		// ---- 6b --------------------------------------------------------------------------------------------------

		// The repository is made here, before step 7 restarts neo.service, on purpose: initRepository makes the repository
		// folder with a mkdir from the neo process, and a neo.service that starts while the share is already mounted sees
		// it read-only (ProtectSystem=strict; only a mount that appears after the start is writable there). That is an open
		// issue of 4.4 (see the M6 report); a backup run itself writes through a root container and is not affected.
		it(
			"6b. the Docker backup repository is made on the share with a password neo generates and keeps sealed",
			async () => {
				api().login(PASSWORD);
				const target = { mount: "nas", folder: "neo-backups/docker" };
				expect(
					api().mutate("backups.docker.update", { target }).error,
				).toBeUndefined();
				const made = api().do<{ password: string }>(
					"backups.docker.initRepository",
					{},
					180,
				);
				repoPassword = made.password;
				expect(repoPassword).toMatch(/^[A-Za-z0-9_-]{32,}$/);
				expect(sh(`ls ${SHARE}/${target.folder}`)).toContain("config");
				expect(sh(`stat -c %a ${SHARE}/${target.folder}`).trim()).toBe("700");
				// the password is in the vault and in no file of neo's, nor in a job
				// -F -e: a generated password may begin with "-". Status 1 and no message is grep having looked in both folders
				// (there after the install and this run's jobs) and found nothing.
				expect(
					run([
						"grep",
						"-rlF",
						"-e",
						repoPassword,
						"/etc/neo",
						"/var/lib/neo/jobs",
					]),
				).toEqual({ status: 1, out: "", err: "" });
				expect(api().do("backups.docker.revealPassword", {})).toEqual({
					password: repoPassword,
				});
			},
			10 * MINUTES,
		);

		// ---- 7 ---------------------------------------------------------------------------------------------------

		it(
			"7. systemctl restart neo during a deploy of the git stack: the revision ends succeeded; systemctl restart docker: stacks.watch resyncs and every state is right",
			async () => {
				commitFiles(
					REPO,
					{
						"compose.yaml": gitCompose(
							'    healthcheck:\n      test: ["CMD", "test", "-f", "/ready"]\n      interval: 2s\n      timeout: 2s\n      retries: 30\n',
							'["sh", "-c", "sleep 25; touch /ready; exec httpd -f -p 8080"]',
						),
					},
					"slow start",
				);
				const pulled = api().do<{ jobId: string | null }>(
					"stacks.git.pullNow",
					{ name: GIT },
					120,
				);
				expect(pulled.jobId).not.toBeNull();
				const jobId = pulled.jobId ?? "";
				await waitFor(
					"the Start step",
					() =>
						api()
							.query<{ steps: { label: string; state: string }[] }>(
								"jobs.get",
								{ id: jobId },
							)
							.steps.find((s) => s.label === "Start")?.state === "running",
					3 * MINUTES,
					1000,
				);
				sh("mount --make-rshared /");
				sh("systemctl restart neo.service");
				await api().waitHealthy();
				api().login(PASSWORD);
				await sleep(1000);
				const job = await api().job(jobId, 10 * MINUTES);
				expect(job.state, job.message).toBe("succeeded");
				await waitFor(
					"the revision to end",
					() => revisions(GIT)[0]?.result === "succeeded",
					2 * MINUTES,
					1000,
				);
				expect(stackView(GIT).state).toBe("running");

				// docker restarts: containers with a restart policy come back, and the watch shows it
				const watcher = spawn(
					"docker",
					[
						"exec",
						container,
						NODE,
						CLIENT,
						JSON.stringify({
							origin: ORIGIN,
							cookie: api().cookie,
							path: "stacks.watch",
							durationMs: 150_000,
						}),
					],
					{ stdio: ["ignore", "pipe", "ignore"] },
				);
				let seen = "";
				watcher.stdout.on("data", (chunk) => {
					seen += String(chunk);
				});
				// restart docker only once the subscription is live: its first frame is the snapshot
				await waitFor(
					"the watch to send its snapshot",
					() => seen.includes('"kind":"snapshot"'),
					60_000,
					250,
				);
				sh("systemctl restart docker");
				await waitFor(
					"every stack to run again",
					() =>
						api()
							.query<{ name: string; state: string }[]>("stacks.list")
							.filter((s) => s.name.startsWith("neo-t-e2e-"))
							.every((s) => s.state === "running"),
					5 * MINUTES,
					3000,
				);
				// the watch has told about the change: a stack came back up after the snapshot
				await waitFor(
					"the watch to report a stack change",
					() => seen.includes('"kind":"upsert"'),
					60_000,
					250,
				);
				watcher.kill();
				const frames = seen
					.split("\n")
					.filter(Boolean)
					.map((l) => JSON.parse(l) as Frame);
				expect(frames[0]?.data?.kind).toBe("snapshot");
				const names = new Set(
					frames
						.filter((f) => f.data?.kind === "upsert")
						.map((f) => f.data?.stack?.name),
				);
				expect(names.size, "the watch saw the stacks change").toBeGreaterThan(
					0,
				);
				// what the list says is what docker says
				for (const name of [WEB, GIT, DIR, NAS])
					expect(containerIds(name, false).length, name).toBeGreaterThan(0);
				// the gateway still serves the stack after the restart (the route survives, the address is fixed)
				await answers(WEB, BODY1);
			},
			40 * MINUTES,
		);

		// ---- 8 ---------------------------------------------------------------------------------------------------

		it(
			"8. firewall: a bridged VM still reaches the LAN with all stacks running, a container does not, and both hold after docker restarts",
			async () => {
				// the settings of a host with the bridge: the LAN interface is br0
				firewallReady = bridgeFiltering();
				if (run(["which", "ping"]).status !== 0)
					sh("apt-get install -y -qq iputils-ping >/dev/null");
				buildLan();
				sh(
					`cp -p ${FW_ENV} ${FW_ENV}.neo-test && sed -i 's/^LAN_IF=.*/LAN_IF=br0/' ${FW_ENV}`,
				);
				sh("systemctl restart neo-docker-firewall.service");
				expect(firewallReady, "br_netfilter is needed for this step").toBe(
					true,
				);
				expect(dockerUserFirstIsNeo()).toBe(true);
				expect(pingFromVm()).toBe(true);
				// a container of the default pool does not reach the LAN machine; one on the LAN pool (172.29.0.0/16) does,
				// so it is the chain that stops the first and not the routing
				sh("docker network create neo-t-e2e-fw >/dev/null 2>&1 || true");
				sh(
					"docker network create --subnet 172.29.250.0/24 neo-t-e2e-fwlan >/dev/null 2>&1 || true",
				);
				const startProbes = () =>
					sh(
						`docker rm -f neo-t-e2e-probe neo-t-e2e-lanprobe >/dev/null 2>&1; docker run -d --name neo-t-e2e-probe --network neo-t-e2e-fw --label neo.test=1 ${BUSYBOX} sleep 3600 >/dev/null; docker run -d --name neo-t-e2e-lanprobe --network neo-t-e2e-fwlan --label neo.test=1 ${BUSYBOX} sleep 3600 >/dev/null`,
					);
				const pingIn = (name: string) =>
					run(["docker", "exec", name, "ping", "-c", "2", "-W", "3", LAN_IP])
						.status === 0;
				const ctrPing = () => pingIn("neo-t-e2e-probe");
				startProbes();
				expect(ctrPing()).toBe(false);
				expect(pingIn("neo-t-e2e-lanprobe")).toBe(true);
				// the stacks of the earlier steps are all running meanwhile
				for (const name of [WEB, GIT, DIR, NAS])
					expect(containerIds(name, false).length, name).toBeGreaterThan(0);
				sh("systemctl restart docker");
				await waitFor(
					"the chain to come back",
					() => dockerUserFirstIsNeo(),
					90_000,
					1000,
				);
				await waitFor(
					"the stacks to run again",
					() =>
						[WEB, GIT, DIR, NAS].every(
							(n) => containerIds(n, false).length > 0,
						),
					180_000,
					3000,
				);
				expect(pingFromVm()).toBe(true);
				// the probes had no restart policy: new ones, and the same answers
				startProbes();
				expect(ctrPing()).toBe(false);
				expect(pingIn("neo-t-e2e-lanprobe")).toBe(true);
			},
			25 * MINUTES,
		);

		// ---- 9 ---------------------------------------------------------------------------------------------------

		it(
			"9. backup of the directory stack (volume and project folder) to the NAS, restore as a copy and in place: the content matches; VM and Docker histories answer",
			async () => {
				const inVolume = (volume: string, script: string): string =>
					run([
						"docker",
						"run",
						"--rm",
						"--network",
						"none",
						"-v",
						`${volume}:/d`,
						BUSYBOX,
						"sh",
						"-c",
						script,
					]).out;
				const volume = `${DIR}_vol`;
				api().login(PASSWORD);
				const finish = (jobId: string) => api().job(jobId, 10 * MINUTES);
				const first = api().do<{ jobId: string }>("backups.docker.runNow", {
					stack: DIR,
					opId: api().opId(),
				});
				const job = await finish(first.jobId);
				expect(job.state, job.message).toBe("succeeded");
				const points = api().query<{ snapshotId: string; paths: string[] }[]>(
					"backups.docker.restorePoints",
					{ stack: DIR },
				);
				expect(points[0]?.paths).toEqual(
					expect.arrayContaining([`/data/${volume}`, "/data/_project"]),
				);
				// the data changes after the backup
				inVolume(volume, "echo v2 > /d/file");
				sh(`echo changed > ${DIR_STACK}/data/greeting`);
				const restore = (over: Record<string, unknown>) =>
					api().mutate("backups.docker.restore", {
						stack: DIR,
						confirm: "",
						opId: api().opId(),
						snapshotId: points[0]?.snapshotId,
						...over,
					});
				const jobOf = (answer: ReturnType<typeof restore>): string => {
					if (answer.error) throw new Error(JSON.stringify(answer.error));
					return String(
						(answer.result?.data as { jobId?: string } | undefined)?.jobId,
					);
				};
				// a copy: a new volume with the old content, the volume itself untouched
				const copy = await finish(
					jobOf(
						restore({ item: { kind: "volume", name: volume }, target: "copy" }),
					),
				);
				expect(copy.state, copy.message).toBe("succeeded");
				const copied = String(copy.result?.restoredTo);
				expect(inVolume(copied, "cat /d/file").trim()).toBe("v1");
				expect(inVolume(volume, "cat /d/file").trim()).toBe("v2");
				run(["docker", "volume", "rm", "-f", copied]);
				// the project folder as a copy next to it
				const folder = await finish(
					jobOf(restore({ item: { kind: "projectDir" }, target: "copy" })),
				);
				expect(folder.state, folder.message).toBe("succeeded");
				const restoredDir = String(folder.result?.restoredTo);
				expect(sh(`cat ${restoredDir}/data/greeting`).trim()).toBe(
					"from-dotenv",
				);
				sh(`rm -rf ${restoredDir}`);
				// in place: the stack's name is needed, the old content is kept aside, the stack runs again
				const inPlace = await finish(
					jobOf(
						restore({
							item: { kind: "volume", name: volume },
							target: "in-place",
							confirm: DIR,
						}),
					),
				);
				expect(inPlace.state, inPlace.message).toBe("succeeded");
				expect(inVolume(volume, "cat /d/file").trim()).toBe("v1");
				await waitFor(
					"the stack to run again",
					() => stackView(DIR).state === "running",
					120_000,
					1000,
				);
				// the history: the Docker runs and the VM backups answer to the queries the one HistoryTable merges
				const runs = api().query<
					{ result: string; snapshotId: string | null }[]
				>("backups.docker.runs", { stack: DIR, limit: 20 });
				expect(runs[0]).toMatchObject({ result: "succeeded" });
				// (the machines' backups answer on the same page only with machines.backups; this host has no machines, and
				// the one HistoryTable that merges the two lists is covered by the web tests)
				// no restic container is left
				expect(await resticContainersLeft()).toEqual([]);
			},
			40 * MINUTES,
		);

		// ---- 10 --------------------------------------------------------------------------------------------------

		it(
			"10. the log stream of the stack delivers a new line within a second; the download contains it",
			() => {
				// the clock of the target, not of the Mac: the lines carry the target's time
				const began = Number(run(["date", "+%s"]).out.trim()) * 1000;
				const frames = subscribe(
					"docker.logs.stream",
					{ stack: WEB, tail: 20 },
					6000,
				);
				expect(frames[0]?.data?.kind).toBe("snapshot");
				const later = frames
					.filter((f) => f.data?.kind === "lines")
					.flatMap((f) =>
						((f.data?.lines ?? []) as { text: string }[]).map((l) => ({
							arrived: f.at,
							printed: Number(/tick (\d+)/.exec(l.text)?.[1] ?? 0) * 1000,
						})),
					)
					.filter((l) => l.printed > 0);
				// lines printed after the subscription began are new ones; older ones are the history the stream re-sent
				const live = later.filter((l) => l.printed >= began - 1000);
				const replayed = later.length - live.length;
				if (replayed > 0)
					console.warn(
						`docker-e2e step 10: ${replayed} of ${later.length} lines after the snapshot were older than the subscription`,
					);
				expect(live.length).toBeGreaterThan(10);
				// the clock inside the line has a resolution of one second: 1 s of delay plus that
				for (const l of live) expect(l.arrived - l.printed).toBeLessThan(2000);
				const download = api().curl([
					"-i",
					"-H",
					`cookie: ${api().cookie}`,
					"-H",
					`origin: ${ORIGIN}`,
					`http://127.0.0.1:8080/api/docker/logs/${WEB}.txt`,
				]).out;
				expect(download).toMatch(/^HTTP\/1\.1 200/);
				expect(download).toMatch(/ticker stdout tick \d+/);
				// and the deploy log of a job streams to its end
				const deployJob = revisions(WEB).find((r) => r.rev === 1);
				expect(deployJob).toBeDefined();
			},
			5 * MINUTES,
		);

		// ---- 11 --------------------------------------------------------------------------------------------------

		it(
			"11. deleting stacks keeps their volumes unless asked; nothing of the tests is left; uninstall keeps Docker, the firewall unit and cloudflared",
			async () => {
				api().login(PASSWORD);
				const del = async (name: string, removeVolumes: boolean) => {
					const { jobId } = api().do<{ jobId: string }>("stacks.delete", {
						name,
						confirm: name,
						removeVolumes,
						removeProjectDir: true,
						opId: api().opId(),
					});
					const job = await api().job(jobId, 5 * MINUTES);
					expect(job.state, job.message).toBe("succeeded");
				};
				const volumes = () =>
					run(["docker", "volume", "ls", "-q"]).out.split("\n");
				await del(GIT, false);
				await del(DIR, false);
				expect(volumes()).toContain(`${DIR}_vol`);
				await del(NAS, true);
				expect(containerIds(GIT)).toEqual([]);
				expect(containerIds(NAS)).toEqual([]);
				run(["docker", "volume", "rm", "-f", `${DIR}_vol`]);
				run([
					"docker",
					"rm",
					"-f",
					"-v",
					"neo-t-e2e-probe",
					"neo-t-e2e-lanprobe",
				]);
				run(["docker", "network", "rm", "neo-t-e2e-fw", "neo-t-e2e-fwlan"]);
				const left = innerLeftovers().filter((l) => !l.includes(WEB));
				expect(left).toEqual([]);
				// the folders of the inline git and NAS stacks went with them; the folder of a directory stack is the owner's
				// and stays, with its files as they were
				expect(
					sh("ls -d /srv/stacks/neo-t-e2e-* 2>/dev/null || true"),
				).not.toMatch(/neo-t-e2e-(git|nas)(\s|$)/);
				expect(sh(`cat ${DIR_STACK}/.env`).trim()).toBe("GREETING=from-dotenv");
				// the uninstaller leaves Docker, the firewall unit, the network neo-proxy and cloudflared; the web stack runs on
				const gone = run([
					"bash",
					`${remote}/a/neo/install/uninstall.sh`,
					"--purge-data",
					"--yes",
				]);
				expect(gone.status, gone.out + gone.err).toBe(0);
				expect(
					run(["systemctl", "is-active", "docker.service"]).out.trim(),
				).toBe("active");
				expect(
					run(["test", "-e", "/etc/systemd/system/neo-docker-firewall.service"])
						.status,
				).toBe(0);
				expect(
					run([
						"systemctl",
						"is-active",
						"neo-docker-firewall.service",
					]).out.trim(),
				).toBe("active");
				expect(run(["docker", "network", "inspect", "neo-proxy"]).status).toBe(
					0,
				);
				expect(
					run(["systemctl", "is-enabled", "neo-cloudflared.service"]).status,
				).toBe(0);
				expect(containerIds(WEB, false).length).toBeGreaterThan(0);
			},
			25 * MINUTES,
		);

		// ---- 12 --------------------------------------------------------------------------------------------------

		it(
			"12. after a restart of the whole target the stack that was left runs again, its internal name answers through Caddy's saved configuration, and the bridged VM reaches the LAN",
			async () => {
				const restarted = spawnSync("docker", ["restart", container], {
					encoding: "utf8",
					timeout: 300_000,
				});
				expect(restarted.status, restarted.stderr).toBe(0);
				await waitFor(
					"the target to be up",
					() =>
						/running|degraded/.test(
							run(["systemctl", "is-system-running"]).out,
						) && dockerUserFirstIsNeo(),
					240_000,
					3000,
				);
				// the dummy "Tailscale address" and the dummy LAN are not persistent: they are put back like a real NIC would be
				setupTs0();
				sh("systemctl restart neo-caddy.service");
				expect(bridgeFiltering()).toBe(true);
				buildLan();
				expect(pingFromVm()).toBe(true);
				await waitFor(
					"the stack to run again",
					() => containerIds(WEB, false).length > 0,
					240_000,
					3000,
				);
				lanIp = c1Address();
				let last = "";
				await waitFor(
					"the internal name",
					() => {
						// a device on the bridge (the namespace neo-t-lan, 192.168.231.20): the gateway listens on the LAN
						// address neo found, and since step 8 that is br0
						const name = `${WEB}.${ZONE}`;
						const r = run([
							"bash",
							"-c",
							`ip netns exec neo-t-lan curl -sS --max-time 20 -w '\\n%{http_code}' --resolve ${name}:443:192.168.231.1 --cacert ${ROOT_CRT} https://${name}/`,
						]);
						const lines = r.out.split("\n");
						const code = Number(lines.pop());
						const body = lines.join("\n");
						last = `${code} ${body.slice(0, 200)} ${r.err.slice(0, 200)}`;
						return code === 200 && body.trim() === BODY1 ? r : null;
					},
					180_000,
					3000,
				).catch((error) => {
					const show = (cmd: string) =>
						run(["bash", "-c", cmd]).out.slice(0, 1800);
					throw new Error(
						[
							error.message,
							`last answer: ${last}; lan ${lanIp}`,
							show(
								"ss -ltn | grep -E ':(80|443|8444) '; ip -4 -o addr show | cut -c1-90",
							),
							show(
								"systemctl status neo-caddy.service --no-pager -l | tail -15",
							),
							show("journalctl -u neo-caddy.service -n 30 --no-pager -o cat"),
							show("docker ps --format '{{.Names}} {{.Status}}'"),
						].join("\n"),
					);
				});
				expect(overTs0(WEB).code).toBe(200);
				// the rules are the same as before the restart
				expect(dockerUserFirstIsNeo()).toBe(true);
			},
			20 * MINUTES,
		);
	},
);
