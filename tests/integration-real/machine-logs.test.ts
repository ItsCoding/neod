import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import { Api, setEnv, waitFor } from "./vm-api.js";
import { realFixture, removeContractLeftovers } from "./vm-host.js";

// 2c.2 on a real host: the QEMU log tab and the snapshot sizes through the RUNNING neo.service and the installed
// neo-helper, with scratch VMs (arm64, QEMU under TCG). Not verified here, only on the NUC: the log of a KVM guest, the
// sizes of snapshots of a guest that has really run for a while.

const remote = `/var/tmp/neo-logs-test-${process.pid}`;
const PASSWORD = "an owner password for the test";
const RUNNING = "ct-logs-run";
const COLD = "ct-logs-cold";
const RAW = "ct-logs-raw";
const NOT_YET = "QEMU has not written a log for this machine yet";

interface LogLine {
	at: number;
	level: string;
	source: string;
	message: string;
}
interface SnapshotView {
	name: string;
	kind: "internal" | "external";
	includesMemory: boolean;
	sizeBytes: number | null;
	memoryBytes: number | null;
}

describe.skipIf(skipRealHost)(
	"QEMU log and snapshot sizes through neo.service",
	() => {
		const api = new Api();
		let work = "";

		const machineNames = () =>
			api.query<{ name: string }[]>("machines.list").map((m) => m.name);
		const seen = (name: string) =>
			waitFor(
				`${name} in the machine list`,
				() => (machineNames().includes(name) ? true : null),
				90_000,
				1000,
			);

		beforeAll(() => {
			work = mkdtempSync(join(tmpdir(), "neo-logs-test-"));
			execFileSync("tar", ["-xzf", releaseTarball(), "-C", work]);
			removeNeo();
			ok(["mkdir", "-p", `${remote}/a`]);
			execFileSync("docker", ["cp", `${work}/.`, `${container}:${remote}/a/`]);
		}, 15 * 60_000);

		afterAll(() => {
			run(["systemctl", "start", "neo-helper.socket"]);
			removeContractLeftovers();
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
		}, 600_000);

		it(
			"1. installs the release with the QEMU log feature on",
			async () => {
				const r = install(`${remote}/a`);
				expect(r.status, r.err + r.out).toBe(0);
				api.signIn(r.out, PASSWORD);
				setEnv(
					"NEO_FEATURES",
					"home,machines,machines.qemu-log,machines.memory-snapshots,settings",
				);
				sh("systemctl restart neo.service");
				await api.waitHealthy();
				expect(api.query<string[]>("features.list")).toContain(
					"machines.qemu-log",
				);
				removeContractLeftovers();
			},
			30 * 60_000,
		);

		it(
			"2. the QEMU log of a started machine has libvirt's first line and the QEMU command line",
			async () => {
				const fixture = await realFixture();
				await fixture.scratch(RUNNING, { running: true });
				await seen(RUNNING);
				const lines = api.query<LogLine[]>("machines.logs", {
					name: RUNNING,
					source: "qemu",
					lines: 200,
				});
				expect(lines.length).toBeGreaterThan(1);
				expect(lines.every((l) => l.source === "qemu")).toBe(true);
				const text = lines.map((l) => l.message).join("\n");
				expect(text).toMatch(/starting up/);
				expect(text).toMatch(/qemu-system-aarch64/);
				// The cap holds.
				const two = api.query<LogLine[]>("machines.logs", {
					name: RUNNING,
					source: "qemu",
					lines: 2,
				});
				expect(two).toHaveLength(2);
			},
			10 * 60_000,
		);

		it(
			"3. a machine that never started has no log yet, which is a line and not an error",
			async () => {
				const fixture = await realFixture();
				await fixture.scratch(COLD);
				await seen(COLD);
				const lines = api.query<LogLine[]>("machines.logs", {
					name: COLD,
					source: "qemu",
					lines: 50,
				});
				expect(lines.map((l) => l.message)).toEqual([NOT_YET]);
			},
			10 * 60_000,
		);

		it(
			"4. an internal snapshot of a running machine lists the RAM it saved, read by the helper",
			async () => {
				api.do(
					"machines.snapshots.create",
					{
						name: RUNNING,
						snapshot: "live-one",
						description: "",
						memory: true,
						opId: api.opId(),
					},
					600,
				);
				const list = api.query<SnapshotView[]>("machines.snapshots.list", {
					name: RUNNING,
				});
				const made = list.find((s) => s.name === "live-one");
				expect(made?.kind).toBe("internal");
				expect(made?.includesMemory).toBe(true);
				expect(made?.memoryBytes ?? 0).toBeGreaterThan(0);
				// The disk delta of an internal snapshot is inside the image: unknown.
				expect(made?.sizeBytes).toBeNull();
			},
			15 * 60_000,
		);

		it(
			"5. an external snapshot with memory lists overlay plus memory file, and one without lists the overlay",
			async () => {
				const fixture = await realFixture();
				await fixture.scratch(RAW, { raw: true, running: true });
				await seen(RAW);
				for (const [snapshot, memory] of [
					["with-ram", true],
					["disk-only", false],
				] as const)
					api.do(
						"machines.snapshots.create",
						{ name: RAW, snapshot, description: "", memory, opId: api.opId() },
						600,
					);
				const list = api.query<SnapshotView[]>("machines.snapshots.list", {
					name: RAW,
				});
				const withRam = list.find((s) => s.name === "with-ram");
				const diskOnly = list.find((s) => s.name === "disk-only");
				expect(withRam?.kind).toBe("external");
				expect(withRam?.includesMemory).toBe(true);
				expect(withRam?.memoryBytes ?? 0).toBeGreaterThan(0);
				expect(withRam?.sizeBytes ?? 0).toBeGreaterThan(
					withRam?.memoryBytes ?? 0,
				);
				expect(diskOnly?.sizeBytes ?? 0).toBeGreaterThan(0);
				expect(diskOnly?.memoryBytes).toBeNull();
			},
			15 * 60_000,
		);

		it(
			"6. with the helper stopped the QEMU source says what to check, and works again when the socket is back",
			async () => {
				sh("systemctl stop neo-helper.socket neo-helper.service");
				const failed = api.curl([
					"-G",
					"-H",
					`cookie: ${api.cookie}`,
					"--data-urlencode",
					`input=${JSON.stringify({ name: RUNNING, source: "qemu", lines: 5 })}`,
					"http://127.0.0.1:8080/trpc/machines.logs",
				]).out;
				expect(failed).toContain(
					"The QEMU log needs neo-helper (sudo systemctl status neo-helper.socket)",
				);
				sh("systemctl start neo-helper.socket");
				const again = api.query<LogLine[]>("machines.logs", {
					name: RUNNING,
					source: "qemu",
					lines: 5,
				});
				expect(again.length).toBeGreaterThan(0);
			},
			5 * 60_000,
		);
	},
);
