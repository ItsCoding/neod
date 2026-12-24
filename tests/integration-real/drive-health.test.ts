import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readSmart } from "../../apps/server/src/disk/health/smart-json.js";
import {
	SMARTCTL,
	smartArgs,
	smartUnitProperties,
} from "../../apps/server/src/helper/smart.js";
import { createRealHelper } from "../../packages/host/src/helper-client.js";
import type { HelperClient } from "../../packages/host/src/ports.js";
import { DriveReading } from "../../packages/shared/src/drive-health.js";
import { DriveList } from "../../packages/shared/src/drives.js";
import {
	container,
	install,
	ok,
	releaseTarball,
	run,
	sh,
	skipRealHost,
} from "./helpers.js";

// `drive.health` in the real neo-helper, installed by the real installer on the dev target. The target has no drive with SMART:
// what is checked is that the installer brought smartmontools and left smartd off, that the operation answers for every listed
// drive without an error, that the journal names no drive id, and that smartctl runs under systemd-run with exactly the unit
// properties and argv the helper uses (for a virtual disk the helper itself runs nothing). Not verified: a drive that answers.
const remote = `/var/tmp/neo-drive-health-test-${process.pid}`;
const NODE = "/opt/neo/node/bin/node";
const SOCKET = "/run/neo-helper/helper.sock";
const RELAY = `const s=require("net").connect(process.argv[1]);s.on("error",()=>process.exit(3));process.stdin.pipe(s);s.pipe(process.stdout);s.on("close",()=>process.exit(0));`;

const relayAs = (user: string) => (): Duplex => {
	const child = spawn(
		"docker",
		["exec", "-i", "-u", user, container, NODE, "-e", RELAY, SOCKET],
		{ stdio: ["pipe", "pipe", "ignore"] },
	);
	const stream = Duplex.from({ readable: child.stdout, writable: child.stdin });
	stream.on("close", () => child.kill());
	return stream;
};

const helper = (): HelperClient =>
	createRealHelper({ connect: relayAs("neo") });

describe.skipIf(skipRealHost)("drive.health on the dev target", () => {
	let work = "";

	beforeAll(() => {
		work = mkdtempSync(join(tmpdir(), "neo-drive-health-test-"));
		execFileSync("tar", ["-xzf", releaseTarball(), "-C", work]);
		ok(["rm", "-rf", remote]);
		ok(["mkdir", "-p", remote]);
		execFileSync("docker", ["cp", `${work}/.`, `${container}:${remote}/`]);
		const result = install(remote);
		if (result.status !== 0)
			throw new Error(
				`install.sh failed (${result.status}): ${result.err}\n${result.out}`,
			);
	}, 15 * 60_000);

	afterAll(() => {
		run(["systemctl", "stop", "neo-helper.service"]);
		run(["rm", "-rf", remote]);
		rmSync(work, { recursive: true, force: true });
	}, 120_000);

	const drives = async () =>
		DriveList.parse(await helper().call("disk.drives", {})).drives;

	it("has smartctl, and smartd neither enabled nor running", () => {
		expect(run(["test", "-x", SMARTCTL]).status).toBe(0);
		expect(
			run(["systemctl", "is-enabled", "smartmontools.service"]).out.trim(),
		).not.toBe("enabled");
		expect(
			run(["systemctl", "is-active", "smartmontools.service"]).out.trim(),
		).not.toBe("active");
	});

	it("answers for every listed drive without an error", async () => {
		const list = await drives();
		expect(list.length).toBeGreaterThan(0);
		for (const drive of list) {
			const reading = DriveReading.parse(
				await helper().call("drive.health", { driveId: drive.id }),
			);
			// the runner's own disk may answer (NVMe), a container's may not: either is an answer
			expect(["ok", "unsupported", "failed"], drive.path).toContain(
				reading.state,
			);
		}
		const journal = sh("journalctl -u neo-helper.service -o cat --no-pager");
		expect(journal).toMatch(/op=drive\.health args=\{"drive":"[0-9a-f]{12}"\}/);
		expect(journal).not.toContain("driveId");
	}, 120_000);

	it("an id that is not listed runs nothing", async () => {
		await expect(
			helper().call("drive.health", { driveId: "no-such-drive" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	it("systemd takes the unit's properties, smartctl runs under them and its exit status comes back", async () => {
		const [drive] = await drives();
		if (!drive) throw new Error("no drive");
		const out = run([
			"systemd-run",
			"--no-ask-password",
			"--quiet",
			"--wait",
			"--pipe",
			"--collect",
			...smartUnitProperties(drive.path, 25).map((p) => `--property=${p}`),
			"--",
			SMARTCTL,
			...smartArgs("sata", drive.path),
		]);
		const json = JSON.parse(out.out) as {
			smartctl: { exit_status: number; messages?: unknown };
		};
		expect(out.status).toBe(json.smartctl.exit_status);
		// Never asleep: a runner's disk asked as a SATA drive cannot say its power mode, and smartctl then says "SLEEP" with
		// the status of standby. What it said is in the failure message.
		expect(
			["ok", "unsupported", "failed"],
			JSON.stringify(json.smartctl.messages),
		).toContain(readSmart(out.out, out.status, Date.now()).state);
	}, 60_000);
});
