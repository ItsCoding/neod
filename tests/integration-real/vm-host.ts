import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	contractName,
	minimalSpec,
	type VmContractFixture,
} from "../../packages/host/src/contract/vm.contract.js";
import { execFileResult, spawnStream } from "../../packages/host/src/exec.js";
import type { HostExec, SpawnStream } from "../../packages/host/src/ports.js";
import { createRealVm } from "../../packages/host/src/real/libvirt.js";
import { container, install, ok, releaseTarball, run } from "./helpers.js";

// Shared setup of the real-driver tests on the dev target: the release is installed once (pools, groups, NVRAM
// templates), and the driver runs on the test machine with its virsh calls executed inside the container as `neo`,
// exactly the user the server runs as.

const REMOTE = "/var/tmp/neo-vmhost";

/** Installs the release with `--allow-tcg --skip-bridge` unless the host already has the pools and the neo user. */
export function ensureVmHost(): void {
	const asNeo = (...args: string[]) =>
		run([
			"runuser",
			"-u",
			"neo",
			"--",
			"virsh",
			"-c",
			"qemu:///system",
			...args,
		]);
	if (
		asNeo("pool-info", "--pool", "neo-vms").status === 0 &&
		asNeo("pool-info", "--pool", "neo-iso").status === 0
	)
		return;
	const work = mkdtempSync(join(tmpdir(), "neo-vmhost-"));
	try {
		execFileSync("tar", ["-xzf", releaseTarball(), "-C", work]);
		ok(["rm", "-rf", REMOTE]);
		ok(["mkdir", "-p", REMOTE]);
		execFileSync("docker", ["cp", `${work}/.`, `${container}:${REMOTE}/`]);
		const result = install(REMOTE);
		if (result.status !== 0)
			throw new Error(
				`install.sh failed (${result.status}): ${result.err}\n${result.out}`,
			);
	} finally {
		rmSync(work, { recursive: true, force: true });
		run(["rm", "-rf", REMOTE]);
	}
}

/** Runs a program inside the dev target as the `neo` user (stdin is passed through). */
export const dockerExec: HostExec = (file, args, opts) =>
	execFileResult(
		"docker",
		["exec", "-i", "-u", "neo", container, file, ...args],
		opts,
	);

/** Streams a program running inside the dev target as `neo`. */
export const dockerSpawn: SpawnStream = (file, args, opts) =>
	spawnStream(
		"docker",
		[
			"exec",
			// `-i` only when the caller writes to the child: without it docker closes the child's input
			...(opts?.stdin ? ["-i"] : []),
			...Object.entries(opts?.env ?? {}).flatMap(([k, v]) => [
				"-e",
				`${k}=${v}`,
			]),
			"-u",
			"neo",
			container,
			file,
			...args,
		],
		{
			...(opts?.stderr ? { stderr: true } : {}),
			...(opts?.stdin ? { stdin: true } : {}),
		},
	);

/** Root virsh inside the container, for setup and cleanup. */
export function rootVirsh(args: string[], input?: string) {
	const dockerArgs = [
		"exec",
		"-i",
		container,
		"virsh",
		"-c",
		"qemu:///system",
		...args,
	];
	try {
		return {
			status: 0,
			out: execFileSync("docker", dockerArgs, {
				encoding: "utf8",
				input: input ?? "",
				stdio: ["pipe", "pipe", "pipe"],
			}),
		};
	} catch (error) {
		const failure = error as { status?: number; stderr?: Buffer | string };
		return { status: failure.status ?? 1, out: String(failure.stderr ?? "") };
	}
}

/** Kills the `virsh event` processes a test left in the container (killing `docker exec` does not end them). */
export function stopEventProcesses(): void {
	run(["pkill", "-f", "virsh -c qemu:///system event"]);
}

const MIB = 2 ** 20;

/** The contract fixture over the real driver, with the scratch machines made through root virsh. */
export async function realFixture(): Promise<VmContractFixture> {
	const driver = createRealVm({ exec: dockerExec, spawn: dockerSpawn });
	const fixture: VmContractFixture = {
		driver,
		async scratch(name, opts = {}) {
			const caps = await driver.capabilities();
			const format: "raw" | "qcow2" = opts.raw ? "raw" : "qcow2";
			const base = minimalSpec(name, caps, { tpm: opts.tpm });
			const spec = {
				...base,
				disks: base.disks.map((d) => ({
					...d,
					volume: `${name}-disk0.${format}`,
					format,
				})),
			};
			const volume = rootVirsh([
				"vol-create-as",
				"--pool",
				"neo-vms",
				"--name",
				`${name}-disk0.${format}`,
				"--capacity",
				`${64 * MIB}b`,
				"--format",
				format,
			]);
			if (volume.status !== 0)
				throw new Error(`vol-create-as failed: ${volume.out}`);
			await driver.define(spec);
			if (opts.running) {
				await driver.power(name, "start");
				const deadline = Date.now() + 60_000;
				for (;;) {
					if ((await driver.get(name))?.state === "running") break;
					if (Date.now() > deadline) throw new Error(`${name} did not start`);
					await new Promise((done) => setTimeout(done, 200));
				}
			}
		},
		async cleanup() {
			removeContractLeftovers();
		},
		// virsh runs inside the container: an injected `touch` would land in one of its working directories.
		async sentinelExists(tag) {
			for (const dir of [
				"/",
				"/root",
				"/tmp",
				"/var/tmp",
				"/home/neo",
				"/var/lib/neo",
				"/var/lib/libvirt/qemu",
				"/opt/neo",
			])
				if (run(["test", "-e", join(dir, tag)]).status === 0) return true;
			return false;
		},
	};
	return fixture;
}

/** Removes every machine and volume the contract made (all are named `ct-*`). */
export function removeContractLeftovers(): void {
	const names = rootVirsh(["list", "--all", "--name"])
		.out.split("\n")
		.filter((n) => n.startsWith("ct-"));
	for (const name of names) {
		rootVirsh(["destroy", "--domain", name]);
		rootVirsh([
			"undefine",
			"--domain",
			name,
			"--nvram",
			"--tpm",
			"--snapshots-metadata",
			"--checkpoints-metadata",
			"--managed-save",
		]);
	}
	for (const pool of ["neo-vms", "neo-iso"]) {
		const volumes = rootVirsh(["vol-list", "--pool", pool])
			.out.split("\n")
			.slice(2)
			.map((line) => line.trim().split(/\s+/)[0] ?? "")
			.filter((v) => v.startsWith("ct-") || v.startsWith("neo-backup-"));
		for (const volume of volumes)
			rootVirsh(["vol-delete", "--pool", pool, "--vol", volume]);
	}
}

export { contractName };
