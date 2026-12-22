import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cleanupInnerDocker, TEST_IMAGES } from "./docker-host.js";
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

// 3.10: log streaming on a real host. The browser's `docker.logs.stream` subscription is played by `logs-client.mjs`
// (run in the target with the release's Node), the download by curl. Everything goes through the running neo.service.
// Not verified here, only on the NUC: a browser rendering of the stream.

const remote = `/var/tmp/neo-t-logs-${process.pid}`;
const CLIENT = `${remote}/logs-client.mjs`;
const NODE = "/opt/neo/node/bin/node";
const PASSWORD = "an owner password for the test";
const ORIGIN = "http://localhost:8080";
const MINUTES = 60_000;
const BUSYBOX = TEST_IMAGES.busybox?.tag ?? "busybox:1.37";
const STACK = "neo-t-logs";
const COMPOSE = `services:\n  ticker:\n    image: ${BUSYBOX}\n    command: ["sh", "-c", "while true; do echo tick $$(date +%s); sleep 0.1; done"]\n`;

let api: Api;
let work = "";

type Frame = {
	at: number;
	event?: {
		kind: string;
		lines?: { at: number; seq: number; text: string; service: string | null }[];
		count?: number;
	};
	error?: { message: string; data?: { code?: string } };
};

const clientArg = (
	input: Record<string, unknown>,
	durationMs: number,
	cookie: string,
): string => JSON.stringify({ origin: ORIGIN, cookie, input, durationMs });

const subscribe = (
	input: Record<string, unknown>,
	durationMs: number,
	cookie = api.cookie,
): Frame[] => {
	const r = run(
		[NODE, CLIENT, clientArg(input, durationMs, cookie)],
		undefined,
		durationMs + 60_000,
	);
	if (r.status !== 0) throw new Error(`logs client failed: ${r.err}`);
	return r.out
		.split("\n")
		.filter(Boolean)
		.map((l) => JSON.parse(l) as Frame);
};

/** `docker logs` processes of the target right now. */
const followers = (): number =>
	Number(
		run([
			"bash",
			"-c",
			"ps -eo args | grep -c '^docker logs' || true",
		]).out.trim(),
	);

describe.skipIf(skipRealHost)(
	"docker log streaming through neo.service",
	() => {
		beforeAll(async () => {
			work = mkdtempSync(join(tmpdir(), "neo-logs-"));
			execFileSync("tar", ["-xzf", releaseTarball(), "-C", work]);
			cleanupInnerDocker();
			sh("rm -rf /srv/stacks/neo-t-*");
			removeNeo();
			ok(["mkdir", "-p", `${remote}/a`]);
			execFileSync("docker", ["cp", `${work}/.`, `${container}:${remote}/a/`]);
			execFileSync("docker", [
				"cp",
				join(root, "tests", "integration-real", "logs-client.mjs"),
				`${container}:${CLIENT}`,
			]);
			copyTrpcWs(remote);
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
			api.do("stacks.create", {
				opId: api.opId(),
				name: STACK,
				source: { kind: "inline" },
				compose: COMPOSE,
				tags: [],
				description: "",
				env: [],
				internal: null,
				publicHostname: null,
				deploy: false,
			});
			const started = api.do<{ jobId: string }>("stacks.deploy", {
				name: STACK,
				opId: api.opId(),
				acknowledge: [],
			});
			const job = await api.job(started.jobId, 10 * MINUTES);
			expect(job.state, job.message).toBe("succeeded");
			// some history before anybody watches
			await sleep(3000);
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
		}, 10 * MINUTES);

		it(
			"a stack printing one line per 100 ms streams within 1 s, after a snapshot of its history",
			() => {
				const frames = subscribe({ stack: STACK, tail: 50 }, 6000);
				expect(frames[0]?.event?.kind).toBe("snapshot");
				const history = frames[0]?.event?.lines ?? [];
				expect(history.length).toBeGreaterThan(5);
				expect(history[0]?.service).toBe("ticker");
				const live = frames
					.filter((f) => f.event?.kind === "lines")
					.flatMap((f) =>
						(f.event?.lines ?? []).map((l) => ({
							arrived: f.at,
							printed: Number(/tick (\d+)/.exec(l.text)?.[1]) * 1000,
							seq: l.seq,
						})),
					);
				expect(live.length).toBeGreaterThan(20);
				// the lines come in batches of 100 ms, not in one lump at the end
				expect(
					frames.filter((f) => f.event?.kind === "lines").length,
				).toBeGreaterThan(20);
				// the clock inside the line has a resolution of one second, so 1 s of delay plus that
				for (const l of live) expect(l.arrived - l.printed).toBeLessThan(2000);
				// no line twice
				const seqs = [...history.map((l) => l.seq), ...live.map((l) => l.seq)];
				expect(new Set(seqs).size).toBe(seqs.length);
			},
			2 * MINUTES,
		);

		it(
			"the download has the lines and needs the cookie and an allowed origin",
			() => {
				const url = `http://127.0.0.1:8080/api/docker/logs/${STACK}.txt`;
				const withCookie = api.curl([
					"-i",
					"-H",
					`cookie: ${api.cookie}`,
					"-H",
					`origin: ${ORIGIN}`,
					url,
				]).out;
				expect(withCookie).toMatch(/^HTTP\/1\.1 200/);
				expect(withCookie.toLowerCase()).toContain(
					"content-disposition: attachment",
				);
				expect(withCookie).toMatch(/ ticker stdout tick \d+/);
				expect(api.curl(["-i", "-H", `origin: ${ORIGIN}`, url]).out).toMatch(
					/^HTTP\/1\.1 401/,
				);
				expect(
					api.curl([
						"-i",
						"-H",
						`cookie: ${api.cookie}`,
						"-H",
						"origin: http://evil.example",
						url,
					]).out,
				).toMatch(/^HTTP\/1\.1 403/);
				expect(
					api.curl(["-i", "-H", `cookie: ${api.cookie}`, url]).out,
				).toMatch(/^HTTP\/1\.1 403/);
			},
			MINUTES,
		);

		it(
			"no docker logs process is left 15 s after the last viewer",
			async () => {
				// the viewer of the first test left less than 10 s ago: its process is still in its grace time
				await waitFor(
					"the first viewer's process to stop",
					() => followers() === 0,
					30_000,
					1000,
				);
				const frames = subscribe({ stack: STACK, tail: 5 }, 3000);
				expect(frames[0]?.event?.kind).toBe("snapshot");
				expect(followers()).toBeGreaterThan(0);
				await sleep(15_000);
				expect(followers()).toBe(0);
			},
			5 * MINUTES,
		);

		it(
			"a signed-out session ends the stream within seconds",
			async () => {
				const other = new Api();
				other.login(PASSWORD);
				run(["rm", "-f", "/var/tmp/neo-t-logs-long.out"]);
				run([
					"bash",
					"-c",
					`(${NODE} ${CLIENT} '${clientArg({ stack: STACK, tail: 5 }, 60_000, other.cookie)}' > /var/tmp/neo-t-logs-long.out 2>&1 &)`,
				]);
				await waitFor(
					"the stream to start",
					() =>
						run(["cat", "/var/tmp/neo-t-logs-long.out"]).out.includes(
							"snapshot",
						),
					30_000,
					500,
				);
				other.do("auth.logout", {});
				await waitFor(
					"the stream to end with UNAUTHENTICATED",
					() =>
						run(["cat", "/var/tmp/neo-t-logs-long.out"]).out.includes(
							"UNAUTHENTICATED",
						),
					30_000,
					1000,
				);
				run(["rm", "-f", "/var/tmp/neo-t-logs-long.out"]);
			},
			5 * MINUTES,
		);
	},
);
