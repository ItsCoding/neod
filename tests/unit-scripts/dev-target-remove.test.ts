import { spawnSync } from "node:child_process";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";

// install/dev-target/down.sh and the recreate path of up.sh against a stub `docker` whose container is hard to remove: `docker rm`
// fails the first N times (the daemon waiting for an exit event of a container whose init has died), and the container stays in
// `docker ps -a` until then. A removal that reports success while the container is still there made the next `docker run
// --name` fail with a name conflict (webhook.test.ts, PR #16).
const src = join(import.meta.dirname, "..", "..", "install", "dev-target");
const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const DAEMON_ERROR =
	"Error response from daemon: cannot remove container: tried to kill container, but did not receive an exit event";

function stubbed(failures: number) {
	const dir = mkdtempSync(join(tmpdir(), "neo-dev-target-rm-"));
	dirs.push(dir);
	for (const f of ["up.sh", "down.sh", "env.sh", "preflight.sh", "Dockerfile"])
		copyFileSync(join(src, f), join(dir, f));
	const bin = join(dir, "bin");
	mkdirSync(bin);
	mkdirSync(join(dir, ".state"));
	writeFileSync(
		join(dir, ".state", "id_ed25519.pub"),
		"ssh-ed25519 AAAA test\n",
	);
	const state = join(dir, "state");
	mkdirSync(state);
	writeFileSync(join(state, "exists"), "");
	writeFileSync(join(state, "rm-count"), "0");
	const log = join(dir, "docker.log");
	writeFileSync(log, "");
	const docker = join(bin, "docker");
	writeFileSync(
		docker,
		[
			"#!/bin/sh",
			'echo "$*" >> "$STUB_LOG"',
			'case "$1" in',
			'  ps) [ -e "$STUB_STATE/exists" ] && echo 05e85eb56d36; exit 0 ;;',
			"  rm)",
			'    n=$(($(cat "$STUB_STATE/rm-count") + 1)); echo "$n" > "$STUB_STATE/rm-count"',
			'    if [ "$n" -le "$STUB_FAILURES" ]; then echo "$STUB_ERROR" >&2; exit 1; fi',
			'    rm -f "$STUB_STATE/exists"; exit 0 ;;',
			"  run)",
			'    if [ -e "$STUB_STATE/exists" ]; then echo "docker: Error response from daemon: Conflict. The container name is already in use" >&2; exit 125; fi',
			'    : > "$STUB_STATE/exists"; exit 0 ;;',
			// the container is up but does not trust this checkout's key: up.sh recreates it
			"  container) echo true; exit 0 ;;",
			"  exec) echo running; exit 0 ;;",
			"esac",
			"exit 0",
			"",
		].join("\n"),
	);
	chmodSync(docker, 0o755);
	return {
		dir,
		state,
		log,
		env: {
			PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`,
			HOME: tmpdir(),
			STUB_LOG: log,
			STUB_STATE: state,
			STUB_FAILURES: String(failures),
			STUB_ERROR: DAEMON_ERROR,
			NEO_PREFLIGHT_FAKE_AVAIL_KB: String(100 * 1024 * 1024),
		},
	};
}

const rmCount = (s: { state: string }) =>
	Number(readFileSync(join(s.state, "rm-count"), "utf8"));

describe("install/dev-target/down.sh", () => {
	test("a removal that fails twice is tried again until the container is gone, and only then says removed", () => {
		const s = stubbed(2);
		const r = spawnSync("/bin/bash", [join(s.dir, "down.sh")], {
			env: s.env,
			encoding: "utf8",
		});
		expect(r.status, r.stderr).toBe(0);
		expect(existsSync(join(s.state, "exists"))).toBe(false);
		expect(rmCount(s)).toBe(3);
		expect(r.stdout).toContain("neo-dev-target removed.");
	});

	test("a container that cannot be removed fails with the daemon's own words, never with 'removed'", () => {
		const s = stubbed(1000);
		const r = spawnSync("/bin/bash", [join(s.dir, "down.sh")], {
			env: { ...s.env, NEO_DEV_TARGET_REMOVE_SECONDS: "2" },
			encoding: "utf8",
		});
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("neo-dev-target is still there after 2s");
		expect(r.stderr).toContain("did not receive an exit event");
		expect(r.stdout).not.toContain("removed.");
	});

	test("a container that is not there is fine, and docker rm is not asked", () => {
		const s = stubbed(0);
		rmSync(join(s.state, "exists"));
		const r = spawnSync("/bin/bash", [join(s.dir, "down.sh")], {
			env: s.env,
			encoding: "utf8",
		});
		expect(r.status, r.stderr).toBe(0);
		expect(rmCount(s)).toBe(0);
	});
});

describe("install/dev-target/up.sh recreating a container", () => {
	test("docker run starts only after the old container is gone, however often the removal fails first", () => {
		const s = stubbed(2);
		const r = spawnSync("/bin/bash", [join(s.dir, "up.sh")], {
			env: s.env,
			encoding: "utf8",
		});
		expect(r.status, r.stderr).toBe(0);
		expect(rmCount(s)).toBe(3);
		expect(r.stderr).not.toContain("Conflict");
		expect(readFileSync(s.log, "utf8")).toMatch(/^run /m);
	});

	test("a container that stays makes up.sh fail at the removal, with the daemon's words, before docker run", () => {
		const s = stubbed(1000);
		const r = spawnSync("/bin/bash", [join(s.dir, "up.sh")], {
			env: { ...s.env, NEO_DEV_TARGET_REMOVE_SECONDS: "2" },
			encoding: "utf8",
		});
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("did not receive an exit event");
		expect(readFileSync(s.log, "utf8")).not.toMatch(/^run /m);
	});
});
