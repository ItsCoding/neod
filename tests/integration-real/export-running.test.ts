import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ok, run, sh, skipRealHost } from "./helpers.js";
import { installNeo, type NeoHost, removeNeoHost } from "./neo-host.js";
import { waitFor } from "./vm-api.js";
import { rootVirsh } from "./vm-host.js";

// 2c.6 on a real host: a RUNNING scratch machine's disk is exported through neo.service from a point-in-time copy
// libvirt writes with `backup-begin` (QEMU under TCG on arm64). The machine keeps running, its disk chain is not
// touched, power is refused while the export runs, and neither the pool copy nor the staging copy stays behind.
// Not verified here, only on the NUC: KVM speed (a copy of a running guest is crash-consistent: backup-begin cannot quiesce).

const remote = `/var/tmp/neo-export-running-${process.pid}`;
const FEATURES = ["home", "machines", "machines.export", "settings"];
const NAME = "export-running";
const EXPORTS = "/var/lib/neo/exports";
const POOL = "/var/lib/libvirt/images/neo-vms";

describe.skipIf(skipRealHost)("export of a running machine", () => {
	let host: NeoHost;

	const stateOf = () =>
		host.api
			.query<{ name: string; state: string }[]>("machines.list")
			.find((m) => m.name === NAME)?.state;
	const blocks = () =>
		rootVirsh(["domblklist", "--domain", NAME, "--details"]).out;
	const leftovers = () =>
		sh(`ls -A ${POOL}`)
			.split("\n")
			.filter((f) => f.startsWith("neo-backup-") || f.includes("neo-export-"));

	beforeAll(async () => {
		host = await installNeo(remote, FEATURES);
		const created = host.api.do("machines.create", {
			opId: host.api.opId(),
			name: NAME,
			preset: "linux",
			source: { kind: "blank" },
			vcpus: 1,
			memoryMiB: 512,
			diskGiB: 1,
			diskBus: "virtio",
			network: { kind: "nat" },
			startAfter: true,
		});
		const job = await host.api.job(String(created.jobId), 120_000);
		if (job.state !== "succeeded")
			throw new Error(`create failed: ${job.message}`);
		await waitFor(
			`${NAME} running`,
			() => stateOf() === "running" || null,
			120_000,
			1000,
		);
	}, 60 * 60_000);

	afterAll(() => {
		if (host) {
			rootVirsh(["destroy", "--domain", NAME]);
			host.api.mutate("machines.delete", {
				name: NAME,
				deleteDisks: true,
				opId: host.api.opId(),
			});
			removeNeoHost(host);
		}
		rootVirsh(["undefine", "--domain", NAME, "--nvram"]);
		run(["rm", "-rf", EXPORTS, "/var/lib/neo/staging"]);
	}, 600_000);

	it(
		"exports the disk of the running machine as a vmdk: it keeps running, its disks are unchanged, power is refused meanwhile, nothing is left behind",
		async () => {
			const before = blocks();
			const started = host.api.do("machines.export", {
				name: NAME,
				target: "vda",
				format: "vmdk",
				destination: "exports",
				opId: host.api.opId(),
			});
			// The machine is held from the moment the export is accepted.
			const refused = host.api.mutate("machines.power", {
				name: NAME,
				action: "forceOff",
				opId: host.api.opId(),
			});
			expect(refused.error?.data?.code).toBe("CONFLICT");

			const job = await host.api.job(String(started.jobId), 240_000);
			expect(job.state, job.message).toBe("succeeded");
			const file = String(job.result?.file);
			expect(file).toMatch(/^export-running-vda-\d{8}-\d{4}\.vmdk$/);

			const info = ok([
				"qemu-img",
				"info",
				"--output=json",
				`${EXPORTS}/${file}`,
			]);
			expect(JSON.parse(info).format).toBe("vmdk");
			expect(sh(`stat -c %a ${EXPORTS}/${file}`).trim()).toBe("600");

			expect(stateOf()).toBe("running");
			expect(blocks()).toBe(before);
			expect(rootVirsh(["domjobinfo", "--domain", NAME]).out).toMatch(
				/Job type:\s+None/,
			);
			expect(leftovers()).toEqual([]);
			expect(sh("ls -A /var/lib/neo/staging 2>/dev/null || true").trim()).toBe(
				"",
			);
			const machine = host.api
				.query<{ name: string; busy: unknown }[]>("machines.list")
				.find((m) => m.name === NAME);
			expect(machine?.busy ?? null).toBeNull();
		},
		10 * 60_000,
	);

	it(
		"a second export right after the first works the same (no checkpoint or job left by the first)",
		async () => {
			const started = host.api.do("machines.export", {
				name: NAME,
				target: "vda",
				format: "qcow2-compressed",
				destination: "exports",
				opId: host.api.opId(),
			});
			const job = await host.api.job(String(started.jobId), 240_000);
			expect(job.state, job.message).toBe("succeeded");
			expect(stateOf()).toBe("running");
			expect(leftovers()).toEqual([]);
		},
		10 * 60_000,
	);
});
