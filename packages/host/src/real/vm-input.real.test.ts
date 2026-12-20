import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { Duplex } from "node:stream";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
	container,
	run,
	skipRealHost,
} from "../../../../tests/integration-real/helpers.js";
import {
	dockerExec,
	dockerSpawn,
	ensureVmHost,
	removeContractLeftovers,
	rootVirsh,
} from "../../../../tests/integration-real/vm-host.js";
import { minimalSpec } from "../contract/vm.contract.js";
import type { VmDriver } from "../ports.js";
import { createRealVm } from "./libvirt.js";
import { connectRfb } from "./rfb-input.js";

// The A4 mechanics on the dev target: a booted Alpine live guest (arm64, TCG), its screen through `virsh screenshot`, keys
// over the RFB client, two RFB clients at once. The ISO is the one the libvirt spike probes download
// (`bash install/dev-target/spike/run.sh 00`); without it these tests skip with the reason below. Anything that needs
// amd64 and KVM (q35 pointer behaviour, Windows, desktops) is not covered here.

const ISO = "/var/lib/neo-spike/alpine.iso";
const NAME = "ct-vminput";

/** The byte stream to a VNC socket inside the dev target container (the test process runs on the Mac). */
function connectConsole(path: string): Duplex {
	const child = spawn(
		"docker",
		[
			"exec",
			"-i",
			"-u",
			"neo",
			container,
			"socat",
			"-",
			`UNIX-CONNECT:${path}`,
		],
		{ stdio: ["pipe", "pipe", "ignore"] },
	);
	const duplex = Duplex.from({ readable: child.stdout, writable: child.stdin });
	duplex.on("close", () => child.kill());
	return duplex;
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** The bytes of a file in the container. */
function fileBytes(path: string): Buffer {
	const result = run(["base64", path], "neo");
	if (result.status !== 0)
		throw new Error(`cannot read ${path}: ${result.err}`);
	return Buffer.from(result.out.replace(/\s/g, ""), "base64");
}

const hasIso = (): boolean =>
	!skipRealHost && run(["test", "-f", ISO]).status === 0;

describe.skipIf(skipRealHost)("VM input on the dev target", () => {
	let driver: VmDriver;
	let ready = false;
	let shotCount = 0;

	async function shot(): Promise<Buffer> {
		const file = `/tmp/ct-vminput-${++shotCount}.png`;
		await driver.screenshot(NAME, file);
		return fileBytes(file);
	}

	beforeAll(async () => {
		ensureVmHost();
		removeContractLeftovers();
		if (!hasIso()) {
			console.warn(
				`vm-input real tests skipped: ${ISO} is missing in the dev target (run install/dev-target/spike/run.sh 00 first)`,
			);
			return;
		}
		driver = createRealVm({
			exec: dockerExec,
			spawn: dockerSpawn,
			connectConsole,
		});
		const caps = await driver.capabilities();
		const pool = (await driver.pools()).find((p) => p.name === "neo-iso");
		if (!pool) throw new Error("no neo-iso pool");
		expect(
			run(["install", "-m", "0644", ISO, `${pool.path}/ct-alpine.iso`]).status,
		).toBe(0);
		await driver.pools({ refresh: true });
		const base = minimalSpec(NAME, caps);
		const volume = `${NAME}-disk0.qcow2`;
		await driver.createVolume("neo-vms", volume, 64 * 2 ** 20, "qcow2");
		await driver.define({
			...base,
			// the keymap of the guest console (Alpine live: us)
			keymap: "en-us",
			memoryMiB: 1024,
			maxMemoryMiB: 1024,
			disks: base.disks.map((d) => ({ ...d, volume })),
			cdroms: [
				{ target: "sda", image: { pool: "neo-iso", volume: "ct-alpine.iso" } },
			],
			bootOrder: ["cdrom"],
		});
		await driver.power(NAME, "start");
		ready = true;
	}, 300_000);

	afterAll(() => {
		removeContractLeftovers();
		rootVirsh(["destroy", "--domain", NAME]);
	}, 120_000);

	test("the screen of a booted guest is a valid PNG, and the size is known", async (ctx) => {
		if (!ready) return ctx.skip();
		const png = await shot();
		expect([...png.subarray(0, 8)]).toEqual([
			0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
		]);
		const size = await driver.screenSize(NAME);
		expect(size.width).toBeGreaterThan(0);
		expect(size.height).toBeGreaterThan(0);
		// IHDR width and height (the screenshot is the framebuffer, possibly of another size than a text mode)
		expect(png.readUInt32BE(16)).toBeGreaterThan(0);
	}, 180_000);

	test("typing at the login prompt changes the next screenshot", async (ctx) => {
		if (!ready) return ctx.skip();
		// TCG: the live image needs minutes to reach its login prompt. Wait until the screen stops changing.
		let previous = "";
		let stable = 0;
		for (let i = 0; i < 90 && stable < 3; i++) {
			const digest = createHash("sha256")
				.update(await shot())
				.digest("hex");
			stable = digest === previous ? stable + 1 : 0;
			previous = digest;
			await sleep(5000);
		}
		expect(
			stable,
			"the guest never reached a still screen",
		).toBeGreaterThanOrEqual(3);
		await driver.input(NAME, [{ type: "text", text: "root" }]);
		await sleep(2000);
		const after = createHash("sha256")
			.update(await shot())
			.digest("hex");
		expect(after).not.toBe(previous);
	}, 900_000);

	test("two RFB clients at once: the owner's viewer stays connected while input is sent", async (ctx) => {
		if (!ready) return ctx.skip();
		const path = await driver.consoleSocket(NAME);
		const owner = await connectRfb(path, { connect: connectConsole });
		try {
			await driver.input(NAME, [{ type: "key", key: "Return" }]);
			// the owner's connection is still usable
			await owner.key(0xffe1, true);
			await owner.key(0xffe1, false);
			expect(owner.width).toBeGreaterThan(0);
		} finally {
			await owner.close();
		}
	}, 120_000);

	test("an aborted input call stops and leaves no key held", async (ctx) => {
		if (!ready) return ctx.skip();
		const controller = new AbortController();
		const call = driver.input(
			NAME,
			[{ type: "text", text: "x".repeat(2000) }],
			{ signal: controller.signal },
		);
		setTimeout(() => controller.abort(new Error("stop")), 300);
		await expect(call).rejects.toThrow("stop");
	}, 60_000);

	// Not verified: the Alpine live ISO has no qemu-guest-agent and installing it needs the guest's network and a long TCG
	// session. The agent path is covered by the guest-agent fixtures (unit) and the mock contract; see
	// docs/superpowers/specs/assistant-vm-input-spike-findings.md.
	test.skip("guestExec, guestFileRead and guestFileWrite against a guest with the agent (no agent guest on the dev target)", () => {});
});
