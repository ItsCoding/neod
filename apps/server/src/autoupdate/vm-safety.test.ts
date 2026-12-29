import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Machine, NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { startRig } from "../../test/start-rig.js";
import { createVmSafety, type VmSafetyDeps } from "./vm-safety.js";

const UUID = "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a61";
const RUN = "0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0";
const SAVED_XML = "<domain><name>web-vm</name></domain>";
const NVRAM = Buffer.from("NVRAM-PLAINTEXT-BYTES").toString("base64");
const TPM_DATA = Buffer.from("TPM-STATE-PLAINTEXT").toString("base64");
const KEY = Buffer.alloc(32, 7);

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-vm-safety-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const machine = (over: Partial<Machine> = {}): Machine =>
	({
		id: UUID,
		name: "web-vm",
		state: "running",
		firmware: "uefi",
		tpm: true,
		...over,
	}) as Machine;

function rig(
	over: {
		support?: Awaited<ReturnType<VmSafetyDeps["driver"]["safetySupport"]>>;
		key?: Buffer | null;
		machine?: Partial<Machine>;
		hasTarget?: boolean;
		backupState?: "succeeded" | "failed";
		releaseFails?: boolean;
		/** What the helper's firmware read returns. */
		/** What the driver says the definition was when it took the snapshot (default: what dumpXml gave). */
		snapshotXml?: string;
		read?: {
			nvram: string | null;
			tpm: { name: string; data: string }[] | null;
			skipped: string[];
		};
	} = {},
) {
	const log: string[] = [];
	let state: Machine["state"] = over.machine?.state ?? "running";
	const m = () => machine({ ...over.machine, state });
	const driver: VmSafetyDeps["driver"] = {
		safetySupport: async () => over.support ?? { ok: true },
		dumpXml: async () => {
			log.push("dumpXml");
			return SAVED_XML;
		},
		safetySnapshot: async (name, id) => {
			log.push(`snapshot ${name} ${id}`);
			return {
				id,
				overlays: [`o-${id}.qcow2`],
				savedXml: over.snapshotXml ?? SAVED_XML,
			};
		},
		revertSafetySnapshot: async (name, id, xml) => {
			log.push(`revert ${name} ${id} ${state} ${xml}`);
		},
		releaseSafetySnapshot: async (name, id) => {
			log.push(`release ${name} ${id}`);
			if (over.releaseFails) throw new Error("merge failed");
		},
	};
	const helper = {
		call: async (op: string, args: Record<string, unknown>) => {
			log.push(
				op === "vm.firmware.write"
					? `helper ${op} ${String(args.step)} ${state}`
					: `helper ${op}`,
			);
			if (op === "vm.firmware.read")
				return (
					over.read ?? {
						nvram: NVRAM,
						tpm: [{ name: "tpm2-00.permall", data: TPM_DATA }],
						skipped: [],
					}
				);
			writes.push(args);
			return { ok: true };
		},
	};
	const writes: Record<string, unknown>[] = [];
	const deps: VmSafetyDeps = {
		driver,
		machines: {
			list: () => [m()],
			power: async (name, action) => {
				log.push(`power ${name} ${action}`);
				state = action === "start" ? "running" : "stopped";
			},
		},
		helper: helper as never,
		backups: {
			hasTarget: () => over.hasTarget ?? false,
			runBeforeUpdate: async (input) => {
				log.push(`backup ${input.name}`);
				return { backupId: "b123", jobId: "job-backup" };
			},
			restoreOver: async (backupId, name) => {
				log.push(`restore ${backupId} ${name} ${state}`);
				return { jobId: "job-restore" };
			},
		},
		dataKey: over.key === undefined ? KEY : over.key,
		stateDir: dir,
		wait: async (jobId) => {
			log.push(`wait ${jobId}`);
			return jobId === "job-backup" && over.backupState === "failed"
				? "failed"
				: "succeeded";
		},
		sleep: async () => {},
	};
	return { safety: createVmSafety(deps), log, writes, deps };
}

const signal = new AbortController().signal;
const runDir = () => join(dir, "auto-update", "vm", RUN);

describe("method", () => {
	test("a machine the driver supports gets a snapshot", async () => {
		expect(await rig().safety.method(machine())).toEqual({
			method: "snapshot",
			reason: null,
		});
	});

	test("an unsupported machine with a backup target gets the backup fallback", async () => {
		const r = rig({
			support: { ok: false, reason: "web-vm has several writable disks" },
			hasTarget: true,
		});
		expect(await r.safety.method(machine())).toEqual({
			method: "backup",
			reason: null,
		});
	});

	test("an unsupported machine without a target gets no method and a reason that names both", async () => {
		const r = rig({
			support: { ok: false, reason: "web-vm has several writable disks" },
		});
		const got = await r.safety.method(machine());
		expect(got.method).toBeNull();
		expect(got.reason).toContain("No safety copy possible");
		expect(got.reason).toContain("set a backup target for this machine");
		expect(got.reason).toContain("several writable disks");
	});

	test("a leftover snapshot is no method (never the backup fallback): it must be cleaned up", async () => {
		const r = rig({
			support: {
				ok: false,
				reason: "x already has a safety snapshot",
				leftover: true,
			},
			hasTarget: true,
		});
		expect(await r.safety.method(machine())).toEqual({
			method: null,
			reason: "an earlier safety snapshot is still there",
		});
	});
});

describe("overlay", () => {
	test("a machine on neod's overlay says which run it belongs to", async () => {
		const r = rig({
			support: {
				ok: false,
				reason: "x already has a safety snapshot",
				leftover: true,
				leftoverId: RUN,
			},
		});
		expect(await r.safety.overlay(machine())).toEqual({ id: RUN });
	});

	test("a disk on top of neod's overlay (or one that names no run) is a leftover with no id", async () => {
		const r = rig({
			support: { ok: false, reason: "x", leftover: true },
		});
		expect(await r.safety.overlay(machine())).toEqual({ id: null });
	});

	test("a supported machine, or one refused for another reason, is on no overlay", async () => {
		expect(await rig().safety.overlay(machine())).toBeNull();
		const r = rig({ support: { ok: false, reason: "several writable disks" } });
		expect(await r.safety.overlay(machine())).toBeNull();
	});
});

describe("take and revert (snapshot)", () => {
	test("the snapshot is made while the machine is held, and a machine something else works on gets none", async () => {
		const r = rig();
		r.deps.machines.hold = async (name, op) => {
			r.log.push(`hold ${name} ${op}`);
			return () => r.log.push("release");
		};
		await r.safety.take(machine(), RUN, signal);
		expect(r.log.slice(0, 4)).toEqual([
			"hold web-vm snapshot",
			"dumpXml",
			`snapshot web-vm ${RUN}`,
			"release",
		]);

		const busy = rig();
		busy.deps.machines.hold = async () => {
			throw new NeoError("CONFLICT", "web-vm is busy: backup");
		};
		await expect(busy.safety.take(machine(), RUN, signal)).rejects.toThrow(
			"web-vm is busy: backup",
		);
		expect(busy.log).toEqual([]);
	});

	test("the definition is saved first, the firmware is read right after the snapshot and sealed with the data key", async () => {
		const r = rig();
		const notes: string[] = [];
		const ref = await r.safety.take(machine(), RUN, signal, (n) =>
			notes.push(n),
		);
		expect(ref).toEqual({
			kind: "vm-snapshot",
			name: `neo-au-${RUN}`,
			firmware: true,
		});
		expect(notes).toEqual([]);
		expect(r.log).toEqual([
			"dumpXml",
			`snapshot web-vm ${RUN}`,
			"helper vm.firmware.read",
		]);
		// pre.xml is on disk before the snapshot could have crashed, and the firmware is not in the clear
		expect(statSync(runDir()).mode & 0o777).toBe(0o700);
		expect(readFileSync(join(runDir(), "pre.xml"), "utf8")).toBe(SAVED_XML);
		const all = readdirSync(runDir(), { recursive: true }).map(String);
		expect(all.length).toBeGreaterThan(2);
		for (const f of all) {
			const p = join(runDir(), f);
			if (statSync(p).isFile()) {
				const text = readFileSync(p, "utf8");
				expect(text).not.toContain("NVRAM-PLAINTEXT");
				expect(text).not.toContain("TPM-STATE");
				expect(statSync(p).mode & 0o777).toBe(0o600);
			}
		}
	});

	test("revert powers the machine off, reverts, writes the firmware back (stage, then commit) while it is stopped, and starts it", async () => {
		const r = rig();
		const ref = await r.safety.take(machine(), RUN, signal);
		r.log.length = 0;
		await r.safety.revert(machine(), ref, signal);
		expect(r.log).toEqual([
			"power web-vm forceOff",
			`revert web-vm ${RUN} stopped ${SAVED_XML}`,
			"helper vm.firmware.write stage stopped",
			"helper vm.firmware.write commit stopped",
			"power web-vm start",
		]);
		const stage = r.writes.find((w) => w.step === "stage") as Record<
			string,
			unknown
		>;
		expect(stage.nvram).toBe(NVRAM);
		expect(stage.tpm).toEqual([{ name: "tpm2-00.permall", data: TPM_DATA }]);
		expect(stage).toMatchObject({ name: "web-vm", uuid: UUID });
		// what a revert used is gone
		expect(existsSync(runDir())).toBe(false);
	});

	test("the definition a revert uses is the one the snapshot was taken against: an edit between the first read and the snapshot is not lost", async () => {
		const edited = "<domain><name>web-vm</name><memory>2</memory></domain>";
		const r = rig({ snapshotXml: edited });
		const ref = await r.safety.take(machine(), RUN, signal);
		expect(readFileSync(join(runDir(), "pre.xml"), "utf8")).toBe(edited);
		r.log.length = 0;
		await r.safety.revert(machine(), ref, signal);
		expect(r.log).toContain(`revert web-vm ${RUN} stopped ${edited}`);
	});

	describe("firmware: true only when what the machine has was read and copied", () => {
		const tpm = [{ name: "tpm2-00.permall", data: TPM_DATA }];
		const take = async (
			read: NonNullable<Parameters<typeof rig>[0]>["read"],
			m: Partial<Machine>,
		) => {
			const r = rig({ read, machine: m });
			const notes: string[] = [];
			const ref = await r.safety.take(machine(m), RUN, signal, (n) =>
				notes.push(n),
			);
			return { ref, notes, r };
		};

		test("a UEFI machine whose NVRAM the helper did not find is not copied: firmware false, a note, nothing is kept in the run folder", async () => {
			const got = await take(
				{ nvram: null, tpm: null, skipped: [] },
				{ tpm: false },
			);
			expect(got.ref).toMatchObject({ kind: "vm-snapshot", firmware: false });
			expect(got.notes.join(" ")).toContain("UEFI");
			expect(existsSync(join(runDir(), "nvram.sealed"))).toBe(false);
		});

		test("a TPM machine whose TPM files the helper did not find (none, or an empty list) is not copied either, and the NVRAM that was read is not kept as if it were enough", async () => {
			for (const none of [null, []]) {
				const got = await take(
					{ nvram: NVRAM, tpm: none, skipped: [] },
					{ tpm: true },
				);
				expect(got.ref).toMatchObject({ firmware: false });
				expect(got.notes.join(" ")).toContain("TPM");
				expect(existsSync(join(runDir(), "nvram.sealed"))).toBe(false);
				rmSync(runDir(), { recursive: true, force: true });
			}
		});

		test("a UEFI machine without a TPM needs the NVRAM only; a BIOS machine with a TPM needs the TPM files only", async () => {
			const uefi = await take(
				{ nvram: NVRAM, tpm: null, skipped: [] },
				{ tpm: false },
			);
			expect(uefi.ref).toMatchObject({ firmware: true });
			expect(uefi.notes).toEqual([]);
			rmSync(runDir(), { recursive: true, force: true });
			const bios = await take(
				{ nvram: null, tpm, skipped: [] },
				{ firmware: "bios", tpm: true },
			);
			expect(bios.ref).toMatchObject({ firmware: true });
		});

		test("a revert of a copy without firmware does not call the helper's write, as before", async () => {
			const got = await take(
				{ nvram: null, tpm: null, skipped: [] },
				{ tpm: false },
			);
			got.r.log.length = 0;
			await got.r.safety.revert(machine(), got.ref, signal);
			expect(got.r.log.join("\n")).not.toContain("vm.firmware.write");
		});
	});

	test("a revert that neod's restart cut off after the firmware was back is finished by calling it again: only the start is left", async () => {
		const r = rig();
		const ref = await r.safety.take(machine(), RUN, signal);
		r.log.length = 0;
		const start = r.deps.machines.power;
		let cut = true;
		r.deps.machines.power = async (name, action, opId) => {
			if (action === "start" && cut) {
				cut = false;
				throw new Error("neod stopped");
			}
			return start(name, action, opId);
		};
		await expect(r.safety.revert(machine(), ref, signal)).rejects.toThrow(
			"neod stopped",
		);
		// the saved state is still there, and the revert is known to be done but the start
		expect(await r.safety.hasSavedState(ref)).toBe(true);
		r.log.length = 0;
		await r.safety.revert(machine({ state: "stopped" }), ref, signal);
		expect(r.log).toEqual(["power web-vm start"]);
		expect(existsSync(runDir())).toBe(false);
		expect(await r.safety.hasSavedState(ref)).toBe(false);
	});

	test("a revert that failed before the firmware was back is done over, in full", async () => {
		const r = rig();
		const ref = await r.safety.take(machine(), RUN, signal);
		const real = r.deps.helper.call;
		let fail = true;
		r.deps.helper.call = (async (op: string, args: never) => {
			if (
				op === "vm.firmware.write" &&
				(args as { step: string }).step === "commit" &&
				fail
			) {
				fail = false;
				throw new Error("disk full");
			}
			return real(op as never, args);
		}) as never;
		await expect(r.safety.revert(machine(), ref, signal)).rejects.toThrow(
			"disk full",
		);
		// the helper does not undo a commit that failed half way itself: the files it moved are put back (fix round 4)
		expect(r.log.at(-1)).toBe("helper vm.firmware.write revert stopped");
		r.log.length = 0;
		await r.safety.revert(machine({ state: "stopped" }), ref, signal);
		expect(r.log).toEqual([
			`revert web-vm ${RUN} stopped ${SAVED_XML}`,
			"helper vm.firmware.write stage stopped",
			"helper vm.firmware.write commit stopped",
			"power web-vm start",
		]);
	});

	test("hasSavedState: a snapshot of a run that took one, not a backup or a run that left nothing", async () => {
		const r = rig();
		expect(
			await r.safety.hasSavedState({
				kind: "vm-snapshot",
				name: `neo-au-${RUN}`,
				firmware: true,
			}),
		).toBe(false);
		const ref = await r.safety.take(machine(), RUN, signal);
		expect(await r.safety.hasSavedState(ref)).toBe(true);
		expect(
			await r.safety.hasSavedState({ kind: "vm-backup", backupId: "b1" }),
		).toBe(false);
	});

	test("a stopped machine is not powered off again", async () => {
		const r = rig({ machine: { state: "stopped" } });
		const ref = await r.safety.take(machine({ state: "stopped" }), RUN, signal);
		r.log.length = 0;
		await r.safety.revert(machine({ state: "stopped" }), ref, signal);
		expect(r.log[0]).toBe(`revert web-vm ${RUN} stopped ${SAVED_XML}`);
	});

	test("without a data key the firmware is not copied, the ref says so and a note is given", async () => {
		const r = rig({ key: null });
		const notes: string[] = [];
		const ref = await r.safety.take(machine(), RUN, signal, (n) =>
			notes.push(n),
		);
		expect(ref).toEqual({
			kind: "vm-snapshot",
			name: `neo-au-${RUN}`,
			firmware: false,
		});
		expect(notes).toEqual(["UEFI and TPM state not saved"]);
		expect(r.log).not.toContain("helper vm.firmware.read");
		r.log.length = 0;
		await r.safety.revert(machine(), ref, signal);
		expect(r.log.join("\n")).not.toContain("vm.firmware.write");
	});

	test("a BIOS machine without a TPM has no firmware to save, and says nothing about it", async () => {
		const r = rig({ key: null, machine: { firmware: "bios", tpm: false } });
		const notes: string[] = [];
		const ref = await r.safety.take(
			machine({ firmware: "bios", tpm: false }),
			RUN,
			signal,
			(n) => notes.push(n),
		);
		expect(ref).toMatchObject({ kind: "vm-snapshot", firmware: true });
		expect(notes).toEqual([]);
		expect(r.log).not.toContain("helper vm.firmware.read");
	});

	test("take refuses when the machine already runs on a safety overlay, and does not snapshot", async () => {
		const r = rig({
			support: {
				ok: false,
				reason: "x already has a safety snapshot",
				leftover: true,
			},
		});
		await expect(r.safety.take(machine(), RUN, signal)).rejects.toMatchObject({
			code: "CONFLICT",
			message: "an earlier safety snapshot is still there",
		});
		expect(r.log.some((l) => l.startsWith("snapshot"))).toBe(false);
	});

	test("a failed snapshot leaves nothing in the state folder", async () => {
		const r = rig();
		r.deps.driver.safetySnapshot = async () => {
			throw new Error("libvirt said no");
		};
		await expect(r.safety.take(machine(), RUN, signal)).rejects.toThrow(
			"libvirt said no",
		);
		expect(existsSync(runDir())).toBe(false);
	});

	test("a firmware write that fails at stage is reverted, and the error goes on", async () => {
		const r = rig();
		const ref = await r.safety.take(machine(), RUN, signal);
		const real = r.deps.helper.call;
		r.deps.helper.call = (async (op: string, args: never) => {
			if (
				op === "vm.firmware.write" &&
				(args as { step: string }).step === "stage"
			)
				throw new Error("disk full");
			return real(op as never, args);
		}) as never;
		r.log.length = 0;
		await expect(r.safety.revert(machine(), ref, signal)).rejects.toThrow(
			"disk full",
		);
		expect(r.writes.map((w) => w.step)).toEqual(["revert"]);
	});
});

describe("take and revert (backup fallback)", () => {
	const unsupported = {
		support: { ok: false as const, reason: "several writable disks" },
		hasTarget: true,
	};

	test("take starts a VM backup of the machine and waits for it", async () => {
		const r = rig(unsupported);
		const ref = await r.safety.take(machine(), RUN, signal);
		expect(ref).toEqual({ kind: "vm-backup", backupId: "b123" });
		expect(r.log).toEqual(["backup web-vm", "wait job-backup"]);
	});

	test("a failed backup is an error, there is no safety copy", async () => {
		const r = rig({ ...unsupported, backupState: "failed" });
		await expect(r.safety.take(machine(), RUN, signal)).rejects.toThrow(
			/backup/i,
		);
	});

	test("revert powers the machine off, restores the backup over it, waits, and starts it", async () => {
		const r = rig(unsupported);
		const ref = await r.safety.take(machine(), RUN, signal);
		r.log.length = 0;
		await r.safety.revert(machine(), ref, signal);
		expect(r.log).toEqual([
			"power web-vm forceOff",
			"restore b123 web-vm stopped",
			"wait job-restore",
			"power web-vm start",
		]);
	});

	test("release of a backup does nothing (normal VM backup retention owns it)", async () => {
		const r = rig(unsupported);
		await r.safety.release(machine(), { kind: "vm-backup", backupId: "b123" });
		expect(r.log).toEqual([]);
	});
});

describe("release", () => {
	test("merges the overlay and deletes the state folder of the run", async () => {
		const r = rig();
		const ref = await r.safety.take(machine(), RUN, signal);
		expect(existsSync(runDir())).toBe(true);
		r.log.length = 0;
		await r.safety.release(machine(), ref);
		expect(r.log).toEqual([`release web-vm ${RUN}`]);
		expect(existsSync(runDir())).toBe(false);
	});

	test("a failed merge throws and keeps the folder (the snapshot is still there)", async () => {
		const r = rig({ releaseFails: true });
		const ref = await r.safety.take(machine(), RUN, signal);
		await expect(r.safety.release(machine(), ref)).rejects.toThrow(
			"merge failed",
		);
		expect(existsSync(runDir())).toBe(true);
	});

	test("discard deletes only the state folder of the run (nothing is merged or powered off), and a missing folder is fine (M-1)", async () => {
		const r = rig();
		const ref = await r.safety.take(machine(), RUN, signal);
		r.log.length = 0;
		await r.safety.discard(ref);
		expect(existsSync(runDir())).toBe(false);
		expect(r.log).toEqual([]);
		await r.safety.discard(ref);
		await expect(
			r.safety.discard({
				kind: "vm-snapshot",
				name: "../../etc",
				firmware: false,
			}),
		).rejects.toMatchObject({ code: "INVALID" });
		await r.safety.discard({ kind: "vm-backup", backupId: "b1" });
	});

	test("a ref with a name that is not neod's is refused before the driver is asked", async () => {
		const r = rig();
		await expect(
			r.safety.release(machine(), {
				kind: "vm-snapshot",
				name: "../../etc",
				firmware: false,
			}),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(r.log).toEqual([]);
	});
});

describe.each([
	["a snapshot", {}],
	[
		"a backup",
		{ support: { ok: false, reason: "a raw disk" }, hasTarget: true },
	],
] as const)(
	"going back to %s starts a machine with a disc from a share",
	(_, over) => {
		const back = async (disc: "closed" | "link") => {
			const host = await startRig("web-vm", disc);
			const r = rig(over as Parameters<typeof rig>[0]);
			const { power } = r.deps.machines;
			r.deps.machines.power = async (name, action, id) => {
				if (action === "start") await host.vm.power(name, action);
				await power(name, action, id);
			};
			const ref = await r.safety.take(machine(), RUN, signal);
			const error = await r.safety.revert(machine(), ref, signal).then(
				() => null,
				(e: unknown) => e,
			);
			await host.done();
			return { error, host };
		};

		test.skipIf(process.getuid?.() === 0)(
			"whose folder neod may not look into",
			async () => {
				const { error, host } = await back("closed");
				expect(error).toBeNull();
				expect(host.starts()).toBe(1);
				expect(host.log).toHaveLength(1);
			},
		);

		test("but not one that is a link", async () => {
			const { error, host } = await back("link");
			expect(error).toMatchObject({
				code: "INVALID",
				message: expect.stringContaining("a.iso is a link"),
			});
			expect(host.starts()).toBe(0);
		});
	},
);
