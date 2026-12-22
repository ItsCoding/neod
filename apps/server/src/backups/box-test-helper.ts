import { join } from "node:path";
import { NeoError } from "@neo/shared";
import type { AgentHelper } from "../agent/ops.js";
import { startTestHost, type TestHost } from "../agent/test-rig.js";
import { finished, makeRig, type Rig } from "./test-rig.js";

// The neo-helper of box 2 for tests: the firmware state of every machine by uuid, with the same steps the real helper has
// (`helper/firmware.ts`): stage, commit (with `keep`: the old state is kept), revert (puts the kept state back) and settle.

export type FirmwareState = {
	nvram: string | null;
	tpm: { name: string; data: string }[] | null;
};

export function boxHelper() {
	const state = new Map<string, FirmwareState>();
	const stagedBy = new Map<string, FirmwareState>();
	const keptBy = new Map<string, FirmwareState>();
	const steps: string[] = [];
	/** Calls to fail with an error after they were done: `["commit"]` fails the next commit once (its answer is lost). */
	const lose: { step: string; times: number; after?: () => void }[] = [];
	/** Calls to refuse before they are done (no effect): `{ step: "commit", error }`. */
	const reject: { step: string; error: Error }[] = [];
	/** While true every call fails at once, without effect (the box is away). */
	const down = { value: false };
	/** Run before a call of this step (`read`, `stage`, `commit`, `revert`, `settle`) is done: it may throw, wait for ever or take the box away. */
	const before: Record<string, (() => void | Promise<void>) | undefined> = {};
	/** Steps that never answer (the panel is killed while it waits): `{ step: "commit" }` hangs the next commit for ever. */
	const hang: { step: string }[] = [];
	/** The `keep` flag of every commit, in order. */
	const commits: { uuid: string; keep: boolean }[] = [];
	const helper: AgentHelper = {
		async call(op, args) {
			const a = args as { uuid: string; step?: string } & Record<
				string,
				unknown
			>;
			if (down.value) throw new NeoError("UNAVAILABLE", "the box is away");
			await before[op === "vm.firmware.read" ? "read" : (a.step ?? "")]?.();
			if (op === "vm.firmware.read")
				return {
					...(state.get(a.uuid) ?? { nvram: null, tpm: null }),
					skipped: [],
				};
			if (op !== "vm.firmware.write") throw new Error(`unexpected ${op}`);
			steps.push(`${a.step}:${a.uuid}`);
			const refused = reject.find((r) => r.step === a.step);
			if (refused) throw refused.error;
			const hanging = hang.findIndex((h) => h.step === a.step);
			if (hanging >= 0) {
				hang.splice(hanging, 1);
				await new Promise(() => {});
			}
			if (a.step === "stage") {
				// the real helper refuses while the kept state of an earlier restore is there (`helper/firmware.ts`)
				if (keptBy.has(a.uuid))
					throw new NeoError(
						"CONFLICT",
						"An earlier restore has not finished with its UEFI and TPM state yet",
					);
				stagedBy.set(a.uuid, {
					nvram: (a.nvram as string | undefined) ?? null,
					tpm: (a.tpm as FirmwareState["tpm"] | undefined) ?? null,
				});
			} else if (a.step === "discard") stagedBy.delete(a.uuid);
			else if (a.step === "commit") {
				commits.push({ uuid: a.uuid, keep: a.keep === true });
				const staged = stagedBy.get(a.uuid);
				if (!staged) throw new NeoError("NOT_FOUND", "Nothing is staged");
				if (a.keep)
					keptBy.set(a.uuid, state.get(a.uuid) ?? { nvram: null, tpm: null });
				state.set(a.uuid, staged);
				stagedBy.delete(a.uuid);
			} else if (a.step === "revert") {
				stagedBy.delete(a.uuid);
				const kept = keptBy.get(a.uuid);
				if (kept) {
					state.set(a.uuid, kept);
					keptBy.delete(a.uuid);
				}
			} else if (a.step === "settle") keptBy.delete(a.uuid);
			const lost = lose.find((l) => l.step === a.step && l.times > 0);
			if (lost) {
				lost.times -= 1;
				lost.after?.();
				throw new NeoError("UNAVAILABLE", "the box went away");
			}
			return { ok: true };
		},
	};
	return {
		helper,
		down,
		reject,
		before,
		state,
		steps,
		kept: keptBy,
		staged: stagedBy,
		lose,
		hang,
		commits,
	};
}

// ---- a rig with one machine on box 2 ----

export const NAME = "box-vm-1";
export const TARGET = { mount: "nas", folder: "neo-backups/vms" } as const;
export const b64 = (text: string) => Buffer.from(text).toString("base64");
export const NVRAM = b64("NVRAM-VARS-OF-BOX-2");
export const TPM = [
	{ name: "tpm2-00.permall", data: b64("SEALED-KEYS-OF-BOX-2") },
];
/** What the machine holds before a restore over it: it must hold this again when the restore fails. */
export const OLD_NVRAM = b64("NVRAM-OF-THE-MACHINE-AS-IT-IS");
export const OLD_TPM = [
	{ name: "tpm2-00.permall", data: b64("KEYS-OF-THE-MACHINE-AS-IT-IS") },
];
/** A wait for a box that is away which takes tens of milliseconds, not a minute. */
export const FAST_WAIT = {
	maxMs: 120,
	pollMs: 10,
	sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
};

export interface BoxRig {
	th: TestHost;
	rig: Rig;
	bh: ReturnType<typeof boxHelper>;
	uuid: string;
	/** Backs the machine up (box 2's firmware state is NVRAM and TPM), then gives the machine the state of OLD_*. */
	backup(): Promise<{ id: string; dir: string }>;
	dispose(): Promise<void>;
}

export async function boxRig(
	opts: Parameters<typeof makeRig>[0] = {},
	poolBytes?: number,
	names: string[] = [NAME],
): Promise<BoxRig> {
	const bh = boxHelper();
	const th = await startTestHost(names, poolBytes, bh.helper);
	const uuid = (await th.box.vm.get(NAME))?.id as string;
	bh.state.set(uuid, { nvram: NVRAM, tpm: TPM });
	const rig = await makeRig({
		vm: th.composite as never,
		boxName: () => "box 2",
		awayWait: FAST_WAIT,
		...opts,
	});
	await rig.machines.refresh();
	return {
		th,
		rig,
		bh,
		uuid,
		async backup() {
			const started = await rig.backups.run({ name: NAME, target: TARGET });
			const view = await finished(rig.jobs, started.jobId);
			if (view.state !== "succeeded")
				throw new Error(`the backup failed: ${view.message}`);
			bh.state.set(uuid, { nvram: OLD_NVRAM, tpm: OLD_TPM });
			return {
				id: started.backupId,
				dir: join(
					rig.base,
					"mnt",
					"nas",
					rig.backups.get(started.backupId).path,
				),
			};
		},
		async dispose() {
			rig.dispose();
			await th.stop();
		},
	};
}
