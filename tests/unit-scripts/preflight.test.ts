import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../..", import.meta.url));
const preflight = join(root, "install/dev-target/preflight.sh");
const prune = join(root, "install/dev-target/prune.sh");
const fakeBin = join(root, "tests/unit-scripts/bin");

const GB = 1024 * 1024;

let work: string;
let log: string;

beforeEach(() => {
	work = mkdtempSync(join(tmpdir(), "neo-preflight-"));
	log = join(work, "docker.log");
	writeFileSync(log, "");
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

function run(script: string, args: string[], env: Record<string, string>) {
	const r = spawnSync("bash", [script, ...args], {
		encoding: "utf8",
		timeout: 20_000,
		env: {
			PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
			HOME: work,
			FAKE_DOCKER_LOG: log,
			...env,
		},
	});
	return { status: r.status, out: r.stdout, err: r.stderr };
}

const dockerCalls = () => readFileSync(log, "utf8").split("\n").filter(Boolean);

describe("preflight.sh", () => {
	it("fails with exit 3 and the prune hint below the threshold", () => {
		const r = run(preflight, [], { NEO_PREFLIGHT_FAKE_AVAIL_KB: `${3 * GB}` });
		expect(r.status).toBe(3);
		expect(r.err).toContain("3 GB free, 20 GB needed");
		expect(r.err).toContain("pnpm dev-target:prune");
		// The seam skips docker entirely.
		expect(dockerCalls()).toEqual([]);
	});

	it("passes above it", () => {
		const r = run(preflight, [], { NEO_PREFLIGHT_FAKE_AVAIL_KB: `${40 * GB}` });
		expect(r.status).toBe(0);
		expect(r.out).toContain("preflight ok");
	});

	it("threshold comes from NEO_DEV_TARGET_MIN_FREE_GB", () => {
		const env = { NEO_PREFLIGHT_FAKE_AVAIL_KB: `${10 * GB}` };
		expect(run(preflight, [], env).status).toBe(3);
		expect(
			run(preflight, [], { ...env, NEO_DEV_TARGET_MIN_FREE_GB: "8" }).status,
		).toBe(0);
		expect(
			run(preflight, [], { ...env, NEO_DEV_TARGET_MIN_FREE_GB: "11" }).status,
		).toBe(3);
	});

	it("refuses a threshold that is not a number", () => {
		const r = run(preflight, [], {
			NEO_PREFLIGHT_FAKE_AVAIL_KB: `${40 * GB}`,
			NEO_DEV_TARGET_MIN_FREE_GB: "$(touch pwned)",
		});
		expect(r.status).toBe(2);
	});

	it("--release checks the Mac disk too (exit 4)", () => {
		const env = {
			NEO_PREFLIGHT_FAKE_AVAIL_KB: `${40 * GB}`,
			NEO_PREFLIGHT_FAKE_MAC_AVAIL_KB: `${2 * GB}`,
		};
		const r = run(preflight, ["--release"], env);
		expect(r.status).toBe(4);
		expect(r.err).toContain("Mac disk is low");
		// Without --release the Mac disk is not looked at.
		expect(run(preflight, [], env).status).toBe(0);
		expect(
			run(preflight, ["--release"], {
				...env,
				NEO_PREFLIGHT_FAKE_MAC_AVAIL_KB: `${9 * GB}`,
			}).status,
		).toBe(0);
	});

	it("measures the docker VM disk through a throwaway container without network", () => {
		const low = run(preflight, [], { FAKE_DOCKER_DF_AVAIL_KB: `${2 * GB}` });
		expect(low.status).toBe(3);
		const calls = dockerCalls();
		const runCall = calls.find((c) => c.startsWith("run "));
		expect(runCall).toBe(
			"run --rm --network none --entrypoint df neo-dev-target -Pk /",
		);
		expect(calls.some((c) => c.startsWith("system df"))).toBe(true);
		expect(
			run(preflight, [], { FAKE_DOCKER_DF_AVAIL_KB: `${30 * GB}` }).status,
		).toBe(0);
	});

	it("exits 5 when docker does not run", () => {
		const r = run(preflight, [], { FAKE_DOCKER_RUN_EXIT: "1" });
		expect(r.status).toBe(5);
	});

	it("waits as long as NEO_PREFLIGHT_WAIT_S says for a slow docker", () => {
		const slow = { FAKE_DOCKER_RUN_DELAY: "2" };
		const short = run(preflight, [], { ...slow, NEO_PREFLIGHT_WAIT_S: "1" });
		expect(short.status).toBe(5);
		expect(short.err).toContain("did not answer within 1 s");
		const long = run(preflight, [], { ...slow, NEO_PREFLIGHT_WAIT_S: "10" });
		expect(long.status).toBe(0);
		expect(run(preflight, [], { NEO_PREFLIGHT_WAIT_S: "x" }).status).toBe(2);
	});
});

describe("prune.sh", () => {
	const ps = [
		"aaa111 neo-dev-c1 running",
		"bbb222 neo-dev-old exited",
		"ccc333 neo-dev-dead created",
	].join("\n");

	it("prune --dry-run lists only labelled containers", () => {
		const r = run(prune, ["--dry-run"], {
			FAKE_DOCKER_PS: ps,
			FAKE_DOCKER_DANGLING: "img111",
		});
		expect(r.status).toBe(0);
		expect(r.out).toContain("keep container neo-dev-c1 (running)");
		expect(r.out).toContain("would remove container neo-dev-old");
		expect(r.out).toContain("would remove container neo-dev-dead");
		expect(r.out).toContain("would remove dangling image img111");
		const calls = dockerCalls();
		// Every listing is filtered by the label; nothing is removed.
		expect(calls.filter((c) => c.startsWith("ps "))).toEqual([
			"ps -a --filter label=neo.dev-target=1 --format {{.ID}} {{.Names}} {{.State}}",
		]);
		expect(calls.filter((c) => c.startsWith("image ls "))).toEqual([
			"image ls --filter dangling=true --filter label=neo.dev-target=1 --format {{.ID}}",
		]);
		expect(
			calls.some((c) => /^(rm|image rm|builder|system|volume)/.test(c)),
		).toBe(false);
	});

	it("removes stopped containers with their volumes, never a running one", () => {
		const r = run(prune, [], { FAKE_DOCKER_PS: ps });
		expect(r.status).toBe(0);
		const calls = dockerCalls();
		expect(calls).toContain("rm -v bbb222");
		expect(calls).toContain("rm -v ccc333");
		expect(calls.some((c) => c.includes("aaa111"))).toBe(false);
	});

	it("never prunes the system, other images or volumes, and the build cache only on request", () => {
		run(prune, [], { FAKE_DOCKER_PS: ps, FAKE_DOCKER_DANGLING: "img111" });
		let calls = dockerCalls();
		expect(calls.some((c) => /prune|--force| -f /.test(c))).toBe(false);
		expect(calls.some((c) => c.startsWith("volume"))).toBe(false);
		expect(calls).toContain("image rm img111");

		writeFileSync(log, "");
		run(prune, ["--build-cache"], {});
		calls = dockerCalls();
		expect(calls).toContain("builder prune --force --filter until=72h");
		expect(calls.some((c) => c.startsWith("system"))).toBe(false);
	});

	it("refuses unknown arguments", () => {
		expect(run(prune, ["--all"], {}).status).toBe(2);
		expect(dockerCalls()).toEqual([]);
	});
});
