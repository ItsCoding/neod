import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DockerContractFixture } from "../../packages/host/src/contract/docker.contract.js";
import { createRealDocker } from "../../packages/host/src/real/docker.js";
import {
	cleanupInnerDocker,
	dockerExec,
	dockerSpawn,
	innerDocker,
	TEST_IMAGES,
} from "./docker-host.js";
import { container, run } from "./helpers.js";

// The real `DockerContractFixture`: the driver on the Mac, docker inside the dev target as `neo`; stacks live under
// /var/lib/neo/test-stacks/neo-t-*; a local registry (`registry:3` on 127.0.0.1:5000) takes the pushes of the tests.

export const STACKS_ROOT = "/var/lib/neo/test-stacks";
export const REGISTRY = "localhost:5000";
export const REGISTRY_NAME = "neo-t-registry";

/** Starts the fixture registry if it is not running (the pinned `registry:3`, no auth, in-memory storage is not used: it needs no volume). */
export function ensureRegistry(): void {
	const state = run([
		"docker",
		"inspect",
		"--format",
		"{{.State.Running}}",
		REGISTRY_NAME,
	]);
	if (state.out.trim() === "true") return;
	run(["docker", "rm", "-f", REGISTRY_NAME]);
	innerDocker([
		"run",
		"-d",
		"--name",
		REGISTRY_NAME,
		"--publish",
		"127.0.0.1:5000:5000",
		"--tmpfs",
		"/var/lib/registry",
		TEST_IMAGES.registry?.tag ?? "registry:3",
	]);
	waitForRegistry(REGISTRY);
}

function waitForRegistry(hostPort: string): void {
	for (let i = 0; i < 60; i++) {
		const r = run([
			"curl",
			"-s",
			"-o",
			"/dev/null",
			"-w",
			"%{http_code}",
			`http://${hostPort}/v2/`,
		]);
		if (r.out.trim() === "200" || r.out.trim() === "401") return;
		execFileSync("sleep", ["1"]);
	}
	throw new Error(`the registry at ${hostPort} did not come up`);
}

/** Puts `localhost:5000/neo-test/web:<tag>` into the fixture registry (and removes the local tag again, so a pull is a pull). */
function pushTag(busybox: string, tag: string): void {
	const ref = `${REGISTRY}/neo-test/web:${tag}`;
	innerDocker(["tag", busybox, ref]);
	innerDocker(["push", ref]);
	innerDocker(["rmi", ref]);
}

export async function realDockerFixture(): Promise<DockerContractFixture> {
	const busybox = TEST_IMAGES.busybox?.tag ?? "busybox:1.37";
	ensureRegistry();
	const driver = createRealDocker({
		exec: dockerExec,
		spawn: dockerSpawn,
		// the shim of docker-host.ts copies a per-call config directory into the target
		tmpDir: tmpdir(),
	});
	const scratch: string[] = [];
	return {
		driver,
		busybox,
		async scratchDir(name, files) {
			const local = mkdtempSync(join(tmpdir(), "neo-docker-scratch-"));
			scratch.push(local);
			for (const [file, text] of Object.entries(files))
				writeFileSync(join(local, file), text);
			const dir = `${STACKS_ROOT}/${name}`;
			execFileSync("docker", ["exec", container, "mkdir", "-p", dir]);
			execFileSync("docker", ["cp", `${local}/.`, `${container}:${dir}`]);
			execFileSync("docker", [
				"exec",
				container,
				"chown",
				"-R",
				"neo:neo",
				STACKS_ROOT,
			]);
			return {
				name,
				directory: dir,
				// only the compose files; `.env` files are not ones (as in the mock's fixture)
				files: Object.keys(files)
					.filter((f) => f.endsWith(".yaml") || f.endsWith(".yml"))
					.map((f) => `${dir}/${f}`),
				envFiles: [],
			};
		},
		registry: {
			ref: (tag) => `${REGISTRY}/neo-test/web:${tag}`,
			push: async (tag) => pushTag(busybox, tag),
		},
		async cleanup() {
			cleanupInnerDocker();
			for (const dir of scratch.splice(0))
				rmSync(dir, { recursive: true, force: true });
		},
	};
}
