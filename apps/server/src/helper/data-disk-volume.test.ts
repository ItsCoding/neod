import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseRecoveryKey, recoveryPassphrase } from "../statelock/recovery.js";
import {
	type StandinState,
	standin,
	standinHeader,
} from "./cryptsetup-standin.js";
import { createVolumes, type VolumeDeps } from "./data-disk-volume.js";
import {
	DISK_KEYS_DIR,
	type DiskKeyRequest,
	runDiskKeyChild,
} from "./disk-key-child.js";
import type { DriveKit, UnitCall } from "./drive-kit.js";

// What the helper asks for and what the child with the keys does, together: the units run the real child and a cryptsetup that
// reads the keys it is given (cryptsetup-standin.ts). The other tests have the one or the other.

const VOLUME = "aaaaaaaa-1111-4222-8333-444455556666";
const DEVICE = "/dev/sdb1";
let base = "";
beforeEach(() => {
	base = mkdtempSync(join(tmpdir(), "neo-volume-"));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

function rig() {
	const state = join(base, "volume.json");
	const keys = join(base, "disk-keys");
	const cryptsetup = async (args: string[], stdin = ""): Promise<number> =>
		standin(state, args, () => Buffer.from(stdin));
	const ran: UnitCall[] = [];
	const unit = async (_scope: string, call: UnitCall) => {
		ran.push(call);
		if (call.file === "cryptsetup")
			return {
				code: await cryptsetup(
					call.args.map((a) => a.replace(DISK_KEYS_DIR, keys)),
				),
				stdout: "",
			};
		const answer = await runDiskKeyChild(
			JSON.parse(call.args.at(-1) ?? "") as DiskKeyRequest,
			{
				dir: keys,
				handoff: join(base, "run"),
				rootUid: process.getuid?.() ?? 0,
				now: Date.now,
				store: async () => {
					throw new Error("no share");
				},
				cryptsetup,
			},
		);
		return { code: 0, stdout: JSON.stringify(answer) };
	};
	const volumes = createVolumes(
		{
			drives: { readText: async () => null, listDir: async () => [] },
			bins: { cryptsetup: "cryptsetup", node: "node", flock: "/usr/bin/flock" },
			units: {} as VolumeDeps["units"],
		},
		{ unit } as unknown as DriveKit,
	);
	writeFileSync(
		state,
		JSON.stringify({
			volume: "",
			slots: {},
			open: [],
			log: [],
		} satisfies StandinState),
	);
	return {
		volumes,
		ran,
		keys,
		state: () => JSON.parse(readFileSync(state, "utf8")) as StandinState,
	};
}

describe("the lock of the key folder", () => {
	it("is held by the real flock for as long as a child that changes something runs", async () => {
		const r = rig();
		await r.volumes.keys("x", {
			action: "make",
			slot: "disk1",
			volume: VOLUME,
		});
		await r.volumes.keys("x", { action: "volume", slot: "disk1" });
		const [change, look] = r.ran;
		expect(change?.file).toBe("/usr/bin/flock");
		expect(look?.file).toBe("node");
		// the same command line, with another folder, a short wait and a program that ends at once
		const args = (change?.args ?? []).slice(0, 5);
		expect(args).toEqual([
			"--wait",
			"30",
			"--conflict-exit-code",
			"75",
			"/etc/neo",
		]);
		const locked = (command: string[]) => [
			"--wait",
			"0.2",
			...args.slice(2, 4),
			base,
			...command,
		];
		const first = spawn(
			"/usr/bin/flock",
			locked(["sh", "-c", "echo up; cat"]),
			{
				stdio: ["pipe", "pipe", "ignore"],
			},
		);
		await once(first.stdout, "data");
		const second = () => spawnSync("/usr/bin/flock", locked(["true"])).status;
		expect(second()).toBe(75);
		first.stdin.end();
		await once(first, "close");
		expect(second()).toBe(0);
	});
});

describe("making an encrypted volume", () => {
	it("leaves one that both keys open, with a copy of its header, and shows neither key", async () => {
		const r = rig();
		await r.volumes.keys("x", {
			action: "make",
			slot: "disk1",
			volume: VOLUME,
		});
		expect(await r.volumes.format("x", "disk1", VOLUME, DEVICE)).toEqual({
			header: true,
		});
		const key = readFileSync(join(r.keys, "disk1.key"));
		const text = readFileSync(join(r.keys, "recovery", "disk1"), "utf8");
		const recovery = recoveryPassphrase(parseRecoveryKey(text) as Buffer);
		expect(r.state()).toMatchObject({
			volume: VOLUME,
			slots: {
				0: key.toString("base64"),
				1: Buffer.from(recovery).toString("base64"),
			},
		});
		expect(readFileSync(join(r.keys, "disk1.header"))).toEqual(
			standinHeader(r.state()),
		);
		expect(
			await r.volumes.keys("x", {
				action: "fetch",
				slot: "disk1",
				volume: VOLUME,
				device: DEVICE,
			}),
		).toMatchObject({ volume: VOLUME, moved: false });
		const shown = JSON.stringify(r.ran);
		for (const secret of [text.trim(), recovery, key.toString("base64")])
			expect(shown).not.toContain(secret);
		expect(r.ran.every((c) => c.stdin === undefined)).toBe(true);
	});

	it("is no success when the recovery key did not go in", async () => {
		const r = rig();
		await r.volumes.keys("x", {
			action: "make",
			slot: "disk1",
			volume: VOLUME,
		});
		// a recovery key that was changed since is not one the child can hand over
		writeFileSync(join(r.keys, "recovery", "disk1"), "nothing");
		expect(await r.volumes.format("x", "disk1", VOLUME, DEVICE)).toBeNull();
	});
});
