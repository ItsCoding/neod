import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
import { loginOnTarget } from "./vm-api.js";

// Background jobs on the dev target: the polkit rule that lets neo start neo-job-* units and nothing else, and the
// SystemdRunner under the real server. A JobService over the real database (tests/integration-real/jobs-scenario.mjs,
// run as neo) starts the jobs; the server is asked through its API.

const remote = `/var/tmp/neo-jobs-test-${process.pid}`;
const SCENARIO = `${remote}/scenario.mjs`;
const NODE = "/opt/neo/node/bin/node";
const PASSWORD = "an owner password for the test";
const ORIGIN = "http://localhost:8080";
const SETUP_URL = /http:\/\/\S+\/setup\?token=([A-Za-z0-9_-]+)/;
const PEM =
	"-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7\n-----END PRIVATE KEY-----";

const asNeo = (...args: string[]) =>
	run(["runuser", "-u", "neo", "--", ...args]);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function trpcPost(path: string, body: unknown, cookie?: string) {
	const r = run([
		"curl",
		"-sS",
		"-i",
		"--max-time",
		"10",
		"-X",
		"POST",
		"-H",
		"content-type: application/json",
		"-H",
		`origin: ${ORIGIN}`,
		...(cookie ? ["-H", `cookie: ${cookie}`] : []),
		"-d",
		JSON.stringify(body),
		`http://127.0.0.1:8080/trpc/${path}`,
	]);
	return r.out;
}

interface JobBody {
	state: string;
	progress: number | null;
	message: string;
	result: Record<string, unknown> | null;
	steps: { label: string; state: string }[];
}

describe.skipIf(skipRealHost)("job runner on a real host", () => {
	let work = "";
	let cookie = "";

	const startJob = (params: Record<string, unknown>) => {
		const r = asNeo(
			"env",
			"NEO_TEST_JOBS=1",
			NODE,
			SCENARIO,
			"start",
			JSON.stringify(params),
		);
		expect(r.status, r.err + r.out).toBe(0);
		const id = /^JOB ([a-z0-9]{12})$/m.exec(r.out)?.[1];
		expect(id, r.out).toBeDefined();
		return id as string;
	};
	const unitActive = (id: string) =>
		run(["systemctl", "is-active", `neo-job-${id}.service`]).out.trim() ===
		"active";
	/** What the server last said about a job, for the message of a wait that timed out. */
	let lastJob = "";
	const getJob = (id: string): JobBody | null => {
		const r = run([
			"curl",
			"-sS",
			"--max-time",
			"10",
			"-G",
			"-H",
			`cookie: ${cookie}`,
			"--data-urlencode",
			`input=${JSON.stringify({ id })}`,
			"http://127.0.0.1:8080/trpc/jobs.get",
		]);
		lastJob = r.out.slice(0, 600);
		try {
			return JSON.parse(r.out).result.data as JobBody;
		} catch {
			return null;
		}
	};
	async function waitFor<T>(
		what: string,
		probe: () => T | null | false | undefined,
		timeoutMs: number,
	): Promise<T> {
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			const value = probe();
			if (value) return value;
			if (Date.now() > deadline)
				throw new Error(
					`timed out waiting for ${what}; last job answer: ${lastJob}`,
				);
			await sleep(500);
		}
	}
	const waitHealthy = () =>
		waitFor(
			"neo to answer",
			() =>
				run([
					"curl",
					"-fsS",
					"-o",
					"/dev/null",
					"http://127.0.0.1:8080/healthz",
				]).status === 0,
			60_000,
		);

	beforeAll(() => {
		work = mkdtempSync(join(tmpdir(), "neo-jobs-test-"));
		execFileSync("tar", ["-xzf", releaseTarball(), "-C", work]);
		removeNeo();
		ok(["mkdir", "-p", `${remote}/a`]);
		execFileSync("docker", ["cp", `${work}/.`, `${container}:${remote}/a/`]);
		execFileSync("docker", [
			"cp",
			fileURLToPath(new URL("./jobs-scenario.mjs", import.meta.url)),
			`${container}:${SCENARIO}`,
		]);
	}, 60 * 60_000);

	afterAll(() => {
		run(["bash", "-c", "systemctl stop 'neo-job-*' 2>/dev/null; true"]);
		run([
			"bash",
			`${remote}/a/neo/install/uninstall.sh`,
			"--purge-data",
			"--yes",
		]);
		removeNeo();
		run(["rm", "-rf", remote, "/etc/polkit-1/rules.d/50-neo-jobs.rules"]);
		run(["systemctl", "restart", "polkit.service"]);
		rmSync(work, { recursive: true, force: true });
	}, 300_000);

	it(
		"installs the release with the jobs stage",
		() => {
			const r = install(`${remote}/a`);
			expect(r.status, r.err + r.out).toBe(0);
			const token = SETUP_URL.exec(r.out)?.[1] ?? "";
			expect(token).not.toBe("");
			expect(trpcPost("auth.setup", { token, password: PASSWORD })).toContain(
				'"ok":true',
			);
			({ cookie } = loginOnTarget(PASSWORD));
			expect(cookie).not.toBe("");
			expect(
				sh("stat -c '%a %U:%G' /etc/polkit-1/rules.d/50-neo-jobs.rules").trim(),
			).toBe("644 root:root");
			expect(sh("stat -c '%a %U:%G' /var/lib/neo/jobs").trim()).toBe(
				"700 neo:neo",
			);
			// Run the server with the test job kind.
			sh(
				"echo NEO_TEST_JOBS=1 >> /etc/neo/neo.env && systemctl restart neo.service",
			);
		},
		30 * 60_000,
	);

	it("neo may start a neo-job unit", async () => {
		await waitHealthy();
		const unit = "neo-job-aaaaaaaaaa01";
		const start = asNeo(
			"systemd-run",
			"--system",
			"--no-ask-password",
			"--collect",
			`--unit=${unit}`,
			"sleep",
			"60",
		);
		// If polkit refused every name here, the transient-unit check passes no `unit` detail on this systemd: BLOCKED.
		expect(start.status, `systemd-run as neo: ${start.err}`).toBe(0);
		expect(run(["systemctl", "is-active", `${unit}.service`]).out.trim()).toBe(
			"active",
		);
		const stop = asNeo(
			"systemctl",
			"stop",
			"--no-ask-password",
			`${unit}.service`,
		);
		expect(stop.status, stop.err).toBe(0);
		expect(
			run(["systemctl", "is-active", `${unit}.service`]).out.trim(),
		).not.toBe("active");
	});

	it("neo may not start another unit name", () => {
		for (const unit of [
			"other-x",
			"neo-job-short",
			"neo-job-ABCDEF012345",
			"neo-job-aaaaaaaaaa01x",
			"neojob-aaaaaaaaaa01",
			"neo-job-aaaaaaaaaa01.timer",
		]) {
			const r = asNeo(
				"systemd-run",
				"--system",
				"--no-ask-password",
				"--collect",
				`--unit=${unit}`,
				"true",
			);
			expect(r.status, unit).not.toBe(0);
			expect(r.err, unit).toMatch(/authentication|authoriz|denied|Access/i);
			expect(run(["systemctl", "is-active", unit]).out.trim(), unit).not.toBe(
				"active",
			);
		}
	});

	it("neo may not stop ssh.service, nor use other verbs on a job unit", () => {
		const stop = asNeo("systemctl", "stop", "--no-ask-password", "ssh.service");
		expect(stop.status).not.toBe(0);
		expect(stop.err).toMatch(/authentication|authoriz|denied|Access/i);
		expect(run(["systemctl", "is-active", "ssh.service"]).out.trim()).toBe(
			"active",
		);
		const restart = asNeo(
			"systemctl",
			"restart",
			"--no-ask-password",
			"neo-job-aaaaaaaaaa01.service",
		);
		expect(restart.status).not.toBe(0);
		const other = asNeo(
			"systemctl",
			"stop",
			"--no-ask-password",
			"neo.service",
		);
		expect(other.status).not.toBe(0);
		expect(run(["systemctl", "is-active", "neo.service"]).out.trim()).toBe(
			"active",
		);
	});

	it(
		"a job runs as a sandboxed unit of user neo and its output is redacted in the log",
		async () => {
			const id = startJob({
				ms: 1500,
				output: `login failed password=hunter2hunter2\n${PEM}`,
			});
			await waitFor("the job unit", () => unitActive(id), 30_000);
			const props = sh(
				`systemctl show neo-job-${id}.service -p User -p NoNewPrivileges -p ProtectSystem -p ProtectHome -p PrivateTmp -p UMask -p WorkingDirectory`,
			);
			expect(props).toContain("User=neo");
			expect(props).toContain("NoNewPrivileges=yes");
			expect(props).toContain("ProtectSystem=strict");
			expect(props).toContain("ProtectHome=yes");
			expect(props).toContain("PrivateTmp=yes");
			expect(props).toContain("UMask=0077");
			expect(props).toContain("WorkingDirectory=/var/lib/neo");
			const view = await waitFor(
				"the job to finish",
				() => {
					const job = getJob(id);
					return job && job.state !== "running" && job.state !== "queued"
						? job
						: null;
				},
				60_000,
			);
			expect(view.state).toBe("succeeded");
			expect(view.result).toEqual({ sleptMs: 1500 });
			const log = sh(`cat /var/lib/neo/jobs/${id}/log`);
			expect(log).toContain("login failed password=[redacted]");
			expect(log).not.toContain("hunter2hunter2");
			expect(log).not.toContain("MIIEvQIBADANBg");
			expect(sh(`stat -c '%a %U' /var/lib/neo/jobs/${id}/log`).trim()).toBe(
				"600 neo",
			);
		},
		5 * 60_000,
	);

	it(
		"a job survives systemctl restart neo and is re-attached as succeeded",
		async () => {
			const id = startJob({ ms: 8000 });
			await waitFor("the job unit", () => unitActive(id), 30_000);
			await sleep(2000);
			const before = getJob(id);
			expect(before?.state).toBe("running");
			sh("systemctl restart neo.service");
			// The unit is not a child of neo.service: it keeps running through the restart.
			expect(unitActive(id) || getJob(id)?.state === "succeeded").toBe(true);
			await waitHealthy();
			const view = await waitFor(
				"the job to be succeeded",
				() => {
					const job = getJob(id);
					return job?.state === "succeeded" ? job : null;
				},
				90_000,
			);
			expect(view.progress).toBe(100);
			expect(view.result).toEqual({ sleptMs: 8000 });
			expect(view.steps).toEqual([{ label: "Sleep", state: "done" }]);
		},
		5 * 60_000,
	);

	it(
		"a job killed without a status is interrupted",
		async () => {
			const id = startJob({ ms: 60_000 });
			await waitFor("the job unit", () => unitActive(id), 30_000);
			sh(`systemctl kill --signal=SIGKILL neo-job-${id}.service`);
			const view = await waitFor(
				"the job to be interrupted",
				() => {
					const job = getJob(id);
					return job?.state === "interrupted" ? job : null;
				},
				60_000,
			);
			expect(view.message).toMatch(/ended without a result/);
		},
		3 * 60_000,
	);

	it(
		"a failing job is failed with its message",
		async () => {
			const id = startJob({ ms: 200, fail: true });
			const view = await waitFor(
				"the job to fail",
				() => {
					const job = getJob(id);
					return job?.state === "failed" ? job : null;
				},
				60_000,
			);
			expect(view.message).toBe("the test job was told to fail");
		},
		3 * 60_000,
	);

	it("verify.sh passes", () => {
		const r = run(["bash", `${remote}/a/neo/install/verify.sh`]);
		expect(r.status, r.out).toBe(0);
		expect(r.out).toContain("PASS  polkit rule is 0644 root:root");
		expect(r.out).toContain("PASS  jobs directory is 0700 neo:neo");
	});

	it("verify.sh fails when the rule is changed", () => {
		sh(
			"cp /etc/polkit-1/rules.d/50-neo-jobs.rules /var/tmp/rule.bak && echo '// x' >> /etc/polkit-1/rules.d/50-neo-jobs.rules",
		);
		try {
			const r = run(["bash", `${remote}/a/neo/install/verify.sh`]);
			expect(r.status).not.toBe(0);
			expect(r.out).toMatch(
				/FAIL {2}polkit rule has the content of this release/,
			);
		} finally {
			sh(
				"cp /var/tmp/rule.bak /etc/polkit-1/rules.d/50-neo-jobs.rules && rm /var/tmp/rule.bak",
			);
		}
	});

	it(
		"a second install run changes nothing in the jobs stage",
		() => {
			const r = install(`${remote}/a`);
			expect(r.status, r.err + r.out).toBe(0);
			expect(r.out).toContain("jobs: no change");
		},
		30 * 60_000,
	);
});
