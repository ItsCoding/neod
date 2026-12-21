import { execFileSync, spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cleanupInnerDocker, TEST_IMAGES } from "./docker-host.js";
import { seedImages } from "./docker-install.js";
import {
	authorizeKey,
	commitFiles,
	createRepo,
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

// 3.4: signed webhooks on the tunnel ingress listener (127.0.0.1:8091). Caddy's `tunnel` server (3.12) is what sits in
// front of it on the NUC; here `curl` inside the target sets the two headers Caddy would set. GitHub itself and the
// real tunnel are not verified here, only on the NUC.

const remote = `/var/tmp/neo-hook-${process.pid}`;
const PASSWORD = "an owner password for the test";
const MINUTES = 60_000;
const BUSYBOX = TEST_IMAGES.busybox?.tag ?? "busybox:1.37";
const REPO = "neo-t-hook";
const STACK = "neo-t-hook";
const COMPOSE = `services:\n  web:\n    image: ${BUSYBOX}\n    command: ["httpd", "-f", "-p", "8080"]\n`;
const TUNNEL = [
	"-H",
	"X-Neo-Listener: tunnel",
	"-H",
	"X-Forwarded-For: 198.51.100.7",
];

let api: Api;
let work = "";
let secret = "";
let hookPath = "";
let serverIp = "";
let firstCommit = "";

/** POST `body` to the ingress listener from inside the target; returns the status and the body text. */
function post(
	path: string,
	body: Buffer | string,
	headers: string[] = [],
	port = 8091,
	timeout = 30,
): { status: number; text: string } {
	const r = spawnSync(
		"docker",
		[
			"exec",
			"-i",
			container,
			"curl",
			"-sS",
			"--max-time",
			String(timeout),
			"-o",
			"-",
			"-w",
			"\n%{http_code}",
			"-X",
			"POST",
			...headers,
			"--data-binary",
			"@-",
			`http://127.0.0.1:${port}${path}`,
		],
		{ input: body, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
	);
	const out = r.stdout ?? "";
	const cut = out.lastIndexOf("\n");
	return { status: Number(out.slice(cut + 1)), text: out.slice(0, cut) };
}

const push = (ref = "refs/heads/main") =>
	Buffer.from(
		JSON.stringify({ ref, after: "f".repeat(40), repository: { name: "x" } }),
	);
const sign = (raw: Buffer, key = secret) =>
	`sha256=${createHmac("sha256", key).update(raw).digest("hex")}`;
const signed = (
	raw: Buffer,
	delivery: string,
	key = secret,
	event = "push",
) => [
	...TUNNEL,
	"-H",
	"Content-Type: application/json",
	"-H",
	`X-Hub-Signature-256: ${sign(raw, key)}`,
	"-H",
	`X-GitHub-Event: ${event}`,
	"-H",
	`X-GitHub-Delivery: ${delivery}`,
];

const revisions = () =>
	api.query<
		{ rev: number; result: string; trigger: string; commit: string | null }[]
	>("stacks.revisions", { name: STACK, limit: 20 });

describe.skipIf(skipRealHost)(
	"git webhooks on the tunnel ingress listener",
	() => {
		beforeAll(async () => {
			work = mkdtempSync(join(tmpdir(), "neo-hook-"));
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
			sh("systemctl restart neo.service");
			await api.waitHealthy();
			api.login(PASSWORD);
			serverIp = startGitServer().ip;
			firstCommit = createRepo(REPO, { "compose.yaml": COMPOSE });
			const url = `ssh://git@${serverIp}/srv/git/${REPO}.git`;
			api.do("stacks.create", {
				opId: api.opId(),
				name: STACK,
				source: {
					kind: "git",
					url,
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
			const key = api.query<{ deployKey: { publicKey: string } }>(
				"stacks.get",
				{
					name: STACK,
				},
			).deployKey;
			authorizeKey(key.publicKey);
			// the owner confirms the fingerprints the first answer showed (trustHost alone trusts nothing, see git.test.ts)
			const first = api.do<{ hostKey?: { fingerprints?: string[] } }>(
				"stacks.git.testAccess",
				{
					url,
					branch: "main",
					auth: "deployKey",
					allowLan: true,
					name: STACK,
				},
			);
			const trusted = api.do<{ ok: boolean; error: string | null }>(
				"stacks.git.testAccess",
				{
					url,
					branch: "main",
					auth: "deployKey",
					allowLan: true,
					name: STACK,
					trustHost: true,
					trustFingerprints: first.hostKey?.fingerprints ?? [],
				},
			);
			expect(trusted.error).toBeNull();
			api.do("stacks.settings.update", {
				name: STACK,
				patch: { autoDeploy: { mode: "webhook", pollMinutes: 5 } },
			});
			api.login(PASSWORD);
			const hook = api.do<{ url: string; secret: string }>(
				"stacks.git.regenerateWebhookSecret",
				{ name: STACK },
			);
			secret = hook.secret;
			hookPath = hook.url.startsWith("/")
				? hook.url
				: new URL(hook.url).pathname;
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

		it("a request without X-Neo-Listener tunnel is 403", () => {
			const raw = push();
			const r = post(hookPath, raw, [
				"-H",
				`X-Hub-Signature-256: ${sign(raw)}`,
				"-H",
				"X-Forwarded-For: 198.51.100.7",
			]);
			expect(r.status).toBe(403);
			expect(revisions()).toEqual([]);
		});

		it("the main port still refuses X-Neo-Listener tunnel (S7)", () => {
			const r = post("/trpc/auth.me", "{}", TUNNEL, 8080);
			expect(r.status).toBe(403);
			const hook = post(hookPath, push(), TUNNEL, 8080);
			expect(hook.status).toBe(403);
		});

		it("the ingress listener answers 404 for /trpc and everything but the hooks route", () => {
			for (const path of ["/trpc/auth.me", "/", "/healthz", "/hooks/other/x"])
				expect(post(path, "{}", TUNNEL).status).toBe(404);
		});

		it("a wrong signature is 401 and deploys nothing; an unknown hook id is 401 with the same body", () => {
			const raw = push();
			const bad = post(hookPath, raw, signed(raw, "bad-1", "not-the-secret"));
			expect(bad.status).toBe(401);
			const unknown = post(
				"/hooks/git/AAAAAAAAAAAAAAAAAAAAAA",
				raw,
				signed(raw, "bad-2"),
			);
			expect(unknown.status).toBe(401);
			expect(unknown.text).toBe(bad.text);
			const none = post(hookPath, raw, TUNNEL);
			expect(none.status).toBe(401);
			expect(none.text).toBe(bad.text);
			expect(revisions()).toEqual([]);
		});

		it("the refusals are in the audit log, without the signature or the secret", () => {
			const rows = run([
				"/opt/neo/node/bin/node",
				"--no-warnings",
				"-e",
				"const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync('/var/lib/neo/neo.db',{readOnly:true});console.log(JSON.stringify(db.prepare(\"select action,target,ip from audit where action like 'webhook.%'\").all()))",
			]).out;
			const audit = JSON.parse(rows) as {
				action: string;
				target: string | null;
				ip: string;
			}[];
			expect(audit.map((a) => a.action)).toEqual(
				expect.arrayContaining([
					"webhook.refused bad-signature",
					"webhook.refused unknown-hook",
				]),
			);
			expect(audit.every((a) => a.ip === "198.51.100.7")).toBe(true);
			expect(rows).not.toContain(secret);
			expect(rows).not.toContain("sha256=");
		});

		it(
			"a GitHub-signed push deploys the head of the branch",
			async () => {
				const raw = push();
				const r = post(hookPath, raw, signed(raw, "good-1"));
				expect(r.status).toBe(202);
				expect(JSON.parse(r.text)).toEqual({ result: "queued" });
				const rev = await waitFor(
					"the webhook deploy",
					() =>
						revisions().find(
							(x) => x.trigger === "webhook" && x.result === "succeeded",
						),
					5 * MINUTES,
					1000,
				);
				expect(rev.commit).toBe(firstCommit);
				const detail = api.query<{ webhook: { lastDelivery: number | null } }>(
					"stacks.get",
					{
						name: STACK,
					},
				);
				expect(detail.webhook.lastDelivery).not.toBeNull();
			},
			15 * MINUTES,
		);

		it(
			"the same delivery id twice deploys once",
			async () => {
				commitFiles(REPO, { "README.md": "x\n" }, "second");
				const raw = push();
				const first = post(hookPath, raw, signed(raw, "dup-1"));
				expect(JSON.parse(first.text).result).toBe("queued");
				await waitFor(
					"the second deploy",
					() => revisions().find((x) => x.rev === 2 && x.result !== "running"),
					5 * MINUTES,
					1000,
				);
				const again = post(hookPath, raw, signed(raw, "dup-1"));
				expect(again.status).toBe(202);
				expect(JSON.parse(again.text).result).toBe("duplicate");
				expect(revisions()).toHaveLength(2);
			},
			15 * MINUTES,
		);

		it("a push to another branch is ignored", () => {
			const raw = push("refs/heads/other");
			const r = post(hookPath, raw, signed(raw, "other-1"));
			expect(r.status).toBe(202);
			expect(JSON.parse(r.text).result).toBe("ignored: branch");
			expect(revisions()).toHaveLength(2);
		});

		it("ping answers pong", () => {
			const raw = Buffer.from("{}");
			const r = post(hookPath, raw, signed(raw, "ping-1", secret, "ping"));
			expect(r.status).toBe(200);
			expect(JSON.parse(r.text).result).toBe("pong");
		});

		it("a 2 MiB body is refused", () => {
			const raw = Buffer.alloc(2 * 1024 * 1024, 0x61);
			const r = post(hookPath, raw, signed(raw, "big-1"));
			expect(r.status).toBe(413);
			expect(revisions()).toHaveLength(2);
		});

		it("more than 30 requests a minute for one hook id are answered 429", () => {
			const raw = push("refs/heads/other");
			let limited = 0;
			for (let i = 0; i < 40; i++) {
				const r = post(hookPath, raw, signed(raw, `flood-${i}`));
				if (r.status === 429) limited += 1;
			}
			expect(limited).toBeGreaterThan(0);
		});
	},
);
