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

// 2c.5 on a real host: the history of a running scratch VM (arm64, QEMU under TCG) is in SQLite, so a restart of
// neo.service keeps the points the charts had. Not verified here, only on the NUC: the numbers of a KVM guest.

const remote = `/var/tmp/neo-vmmetrics-test-${process.pid}`;
const PASSWORD = "an owner password for the test";
const VM = "ct-vmm-run";

interface Point {
	at: number;
	cpuPercent: number | null;
}

describe.skipIf(skipRealHost)(
	"VM metrics history survives a restart of neo",
	() => {
		const api = new Api();
		let work = "";

		const stats = (range: "1h" | "24h" | "7d" = "1h") =>
			api.query<Point[]>("machines.stats", { name: VM, range });

		beforeAll(() => {
			work = mkdtempSync(join(tmpdir(), "neo-vmmetrics-test-"));
			execFileSync("tar", ["-xzf", releaseTarball(), "-C", work]);
			removeNeo();
			ok(["mkdir", "-p", `${remote}/a`]);
			execFileSync("docker", ["cp", `${work}/.`, `${container}:${remote}/a/`]);
		}, 15 * 60_000);

		afterAll(() => {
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
			"1. installs the release with machines on",
			async () => {
				const r = install(`${remote}/a`);
				expect(r.status, r.err + r.out).toBe(0);
				api.signIn(r.out, PASSWORD);
				setEnv("NEO_FEATURES", "home,machines,settings");
				sh("systemctl restart neo.service");
				await api.waitHealthy();
				removeContractLeftovers();
			},
			30 * 60_000,
		);

		it(
			"2. a running scratch VM collects points, and they are all still there after systemctl restart neo",
			async () => {
				const fixture = await realFixture();
				await fixture.scratch(VM, { running: true });
				await waitFor(
					`${VM} in the machine list`,
					() =>
						api
							.query<{ name: string }[]>("machines.list")
							.some((m) => m.name === VM),
					90_000,
					1000,
				);
				// The sampler runs every 30 s without a chart open: three points take about a minute and a half.
				const before = await waitFor(
					"three points of the running machine",
					() => {
						const points = stats();
						return points.length >= 3 ? points : null;
					},
					6 * 60_000,
					5000,
				);
				sh("systemctl restart neo.service");
				await api.waitHealthy();
				// Asked at once, before the new sampler has taken a second sample: the points are the stored ones.
				const after = stats();
				const kept = new Set(after.map((p) => p.at));
				for (const point of before) expect(kept.has(point.at)).toBe(true);
				// the 24 h and 7 d answers come from the stored tiers too
				expect(stats("24h").length).toBeGreaterThanOrEqual(1);
				expect(stats("7d").length).toBeGreaterThanOrEqual(1);
			},
			15 * 60_000,
		);
	},
);
