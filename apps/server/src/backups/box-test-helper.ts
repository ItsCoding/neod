import {
	chmodSync,
	existsSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { NeoError } from "@neo/shared";
import type { AgentHelper } from "../agent/ops.js";
import { startTestHost, type TestHost } from "../agent/test-rig.js";
import { createFirmwareModule } from "../helper/firmware.js";
import { runOp } from "../helper/ops.js";
import { finished, makeRig, type Rig } from "./test-rig.js";

// The neo-helper of box 2 for tests: the REAL firmware module (`helper/firmware.ts`) on a folder of the test, behind the agent, so what
// the tests see is what the helper does to the files (fix round 3: the earlier fake kept state by UUID, had no running machine and
// no concurrency). Around it, the faults a test may ask for: a lost answer, a refusal, a box that is away, a call that never answers.

export type FirmwareState = {
	nvram: string | null;
	tpm: { name: string; data: string }[] | null;
};

const NVRAM_SUFFIX = "_VARS.qcow2";
const SIDE = /\.neo-(new|prev|none)(-[0-9a-f-]+)?$/;

export function boxHelper(
	/** What the helper takes as UEFI and TPM state of one machine (small for the tests of the limit; a real NVRAM needs the real one). */
	opts: { maxBytes?: number } = {},
) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "neo-box-fw-")));
	const nvramDir = join(root, "nvram");
	const swtpmDir = join(root, "swtpm");
	const runDir = join(root, "run");
	for (const dir of [nvramDir, swtpmDir, join(runDir, "swtpm")])
		mkdirSync(dir, { recursive: true });
	// neod's own folder for the older files the helper sets aside (install stage 65 makes it, root only)
	const keptDir = join(root, "kept");
	mkdirSync(keptDir, { mode: 0o700 });
	/** The bytes of every file the helper set aside, of one machine or of all. */
	const asideFiles = (uuid?: string): Buffer[] => {
		const walk = (dir: string): Buffer[] =>
			existsSync(dir)
				? readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
						e.isDirectory()
							? walk(join(dir, e.name))
							: [readFileSync(join(dir, e.name))],
					)
				: [];
		return walk(uuid ? join(keptDir, uuid) : keptDir);
	};
	writeFileSync(join(root, "qemu.conf"), 'swtpm_user = "tss"\n');
	writeFileSync(join(root, "passwd"), "tss:x:106:107::/:/bin/false\n");
	writeFileSync(join(root, "group"), "tss:x:107:\n");
	const tpmDir = (uuid: string) => join(swtpmDir, uuid, "tpm2");
	/** Where a path of libvirt's folders on the box is in this test. */
	const here = (path: string): string => {
		for (const [real, dir] of [
			["/var/lib/libvirt/qemu/nvram/", nvramDir],
			["/var/lib/libvirt/swtpm/", swtpmDir],
		] as const)
			if (path.startsWith(real)) return join(dir, path.slice(real.length));
		throw new Error(`${path} is not in a folder of libvirt`);
	};
	/**
	 * The helper process dies at the `at`th file operation of the next call of `step` (fix round 4): that one and every later one of
	 * the call never happen, nothing of its clean-up runs. The caller then sees what `ends` says: `hang` (the panel died with it, no
	 * answer ever comes) or `away` (the connection broke: UNAVAILABLE, and the box stays away for `awayMs`). `fired` counts the cuts.
	 */
	const cut = {
		step: "",
		at: 0,
		ends: "hang" as "hang" | "away",
		awayMs: 0,
		fired: 0,
		seen: 0,
		on: false,
		dead: false,
	};
	const DIED = new Error("the helper process died");
	const module = createFirmwareModule({
		hook: (point) => {
			if (point === "opened" || !cut.on) return;
			if (cut.dead) throw DIED;
			cut.seen += 1;
			if (cut.seen === cut.at) {
				cut.dead = true;
				throw DIED;
			}
		},
		nvramDir,
		swtpmDir,
		keptDir,
		now: () => Date.now(),
		qemuRunDir: runDir,
		swtpmRunDir: join(runDir, "swtpm"),
		qemuConf: join(root, "qemu.conf"),
		passwd: join(root, "passwd"),
		group: join(root, "group"),
		fchown: async () => {},
		// no /proc on every development machine: an open file is found by its inode in the folders it can be in
		resolveFd: async (fd) => {
			const open = fstatSync(fd);
			const dirs = [
				nvramDir,
				...readdirSync(swtpmDir).map((u) => tpmDir(u)),
			].filter((d) => existsSync(d));
			for (const dir of dirs)
				for (const name of readdirSync(dir)) {
					const st = lstatSync(join(dir, name));
					if (st.ino === open.ino && st.dev === open.dev)
						return join(dir, name);
				}
			return "";
		},
		dirPath: (_handle, opened) => opened,
		rootUid: process.getuid?.() ?? 0,
		maxBytes: opts.maxBytes ?? 1024 * 1024,
	});
	/** The name of each machine (the NVRAM file is named after it), from the calls and from `state.set`. */
	const names = new Map<string, string>();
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
	/** Steps that wait for `release()` before they reach the helper (a call that is under way while something else happens). */
	const gate: { step: string; reached: () => void; release: Promise<void> }[] =
		[];
	/** The `keep` flag of every commit, in order. */
	const commits: { uuid: string; keep: boolean }[] = [];
	/** Calls inside the helper now, and the most there ever were at once. */
	const calls = { now: 0, most: 0 };

	const filesOf = (uuid: string) => {
		const name = names.get(uuid);
		const tpm = existsSync(tpmDir(uuid)) ? readdirSync(tpmDir(uuid)) : [];
		const nvram = readdirSync(nvramDir).filter(
			(e) =>
				(name !== undefined && e.startsWith(`${name}${NVRAM_SUFFIX}`)) ||
				e.endsWith(`-${uuid}`),
		);
		return { name, tpm, nvram };
	};
	const read = (uuid: string): FirmwareState | undefined => {
		const { name, tpm } = filesOf(uuid);
		const nvramPath =
			name === undefined ? null : join(nvramDir, `${name}${NVRAM_SUFFIX}`);
		const nvram =
			nvramPath && existsSync(nvramPath)
				? readFileSync(nvramPath).toString("base64")
				: null;
		const live = tpm.filter((e) => !SIDE.test(e)).sort();
		if (nvram === null && live.length === 0) return undefined;
		return {
			nvram,
			tpm:
				live.length === 0
					? null
					: live.map((e) => ({
							name: e,
							data: readFileSync(join(tpmDir(uuid), e)).toString("base64"),
						})),
		};
	};
	const state = {
		get: read,
		/** Gives a machine live files (what it holds now): the owner ran it, or a backup was taken of this. */
		set(uuid: string, value: FirmwareState, name?: string) {
			if (name) names.set(uuid, name);
			const known = names.get(uuid);
			if (!known) throw new Error(`no name known for ${uuid}`);
			const nvramPath = join(nvramDir, `${known}${NVRAM_SUFFIX}`);
			if (value.nvram === null) rmSync(nvramPath, { force: true });
			else writeFileSync(nvramPath, Buffer.from(value.nvram, "base64"));
			mkdirSync(tpmDir(uuid), { recursive: true });
			for (const e of readdirSync(tpmDir(uuid)))
				if (!SIDE.test(e)) rmSync(join(tpmDir(uuid), e));
			for (const f of value.tpm ?? [])
				writeFileSync(
					join(tpmDir(uuid), f.name),
					Buffer.from(f.data, "base64"),
				);
		},
	};
	const sideOf = (uuid: string, kinds: string[]) => {
		const { tpm, nvram } = filesOf(uuid);
		return [...tpm, ...nvram].filter((e) => {
			const m = SIDE.exec(e);
			return m !== null && kinds.includes(m[1] as string);
		});
	};
	const known = () => [...new Set([...names.keys(), ...readdirSync(swtpmDir)])];
	/** The machines that have kept files (`.neo-prev`, `.neo-none`). */
	const kept = {
		has: (uuid: string) => sideOf(uuid, ["prev", "none"]).length > 0,
		get size() {
			return known().filter((u) => kept.has(u)).length;
		},
		files: (uuid: string) => sideOf(uuid, ["prev", "none"]),
	};
	/** The machines that have staged files (`.neo-new`). */
	const staged = {
		has: (uuid: string) => sideOf(uuid, ["new"]).length > 0,
		get size() {
			return known().filter((u) => staged.has(u)).length;
		},
	};

	const helper: AgentHelper = {
		async call(op, args) {
			const a = args as { uuid: string; name: string; step?: string } & Record<
				string,
				unknown
			>;
			if (down.value) throw new NeoError("UNAVAILABLE", "the box is away");
			await before[op === "vm.firmware.read" ? "read" : (a.step ?? "")]?.();
			if (a.name && a.uuid && !names.has(a.uuid)) names.set(a.uuid, a.name);
			if (op !== "vm.firmware.read" && op !== "vm.firmware.write")
				throw new Error(`unexpected ${op}`);
			if (op === "vm.firmware.write") {
				steps.push(`${a.step}:${a.uuid}`);
				const refused = reject.find((r) => r.step === a.step);
				if (refused) throw refused.error;
				const hanging = hang.findIndex((h) => h.step === a.step);
				if (hanging >= 0) {
					hang.splice(hanging, 1);
					await new Promise(() => {});
				}
				const gated = gate.findIndex((g) => g.step === a.step);
				if (gated >= 0) {
					const [g] = gate.splice(gated, 1);
					g?.reached();
					await g?.release;
				}
				if (a.step === "commit")
					commits.push({ uuid: a.uuid, keep: a.keep === true });
			}
			calls.now += 1;
			calls.most = Math.max(calls.most, calls.now);
			cut.on = cut.at > 0 && op === "vm.firmware.write" && a.step === cut.step;
			let result: unknown;
			try {
				({ result } = await runOp(module.ops as never, op, args));
			} catch (error) {
				if (!cut.dead) throw error;
				// the process is gone; the next call reaches a new one
				Object.assign(cut, { at: 0, seen: 0, on: false, dead: false });
				cut.fired += 1;
				if (cut.ends === "hang") await new Promise(() => {});
				down.value = true;
				setTimeout(() => {
					down.value = false;
				}, cut.awayMs);
				throw new NeoError("UNAVAILABLE", "the box went away");
			} finally {
				calls.now -= 1;
				cut.on = false;
			}
			const lost =
				op === "vm.firmware.write" &&
				lose.find((l) => l.step === a.step && l.times > 0);
			if (lost) {
				lost.times -= 1;
				lost.after?.();
				throw new NeoError("UNAVAILABLE", "the box went away");
			}
			return result;
		},
	};
	return {
		helper,
		cut,
		down,
		reject,
		before,
		state,
		steps,
		kept,
		staged,
		lose,
		hang,
		commits,
		calls,
		names,
		/** The next call of `step` stops before the helper until the returned `release` is called; `reached` resolves when it is there. */
		hold(step: string) {
			let release: () => void = () => {};
			let reached: () => void = () => {};
			const there = new Promise<void>((r) => {
				reached = r;
			});
			const go = new Promise<void>((r) => {
				release = r;
			});
			gate.push({ step, reached, release: go });
			return { reached: there, release };
		},
		/** Whether any file of the NVRAM folder or of a TPM folder (live, staged or set aside) holds these bytes. */
		holds(data: string): boolean {
			const want = Buffer.from(data, "base64");
			return [nvramDir, ...readdirSync(swtpmDir).map((u) => tpmDir(u))]
				.filter((dir) => existsSync(dir))
				.some((dir) =>
					readdirSync(dir).some((e) => readFileSync(join(dir, e)).equals(want)),
				);
		},
		/** Whether a file the helper set aside (of this machine, or of any) holds these bytes. */
		asideHolds(data: string, uuid?: string): boolean {
			const want = Buffer.from(data, "base64");
			return asideFiles(uuid).some((f) => f.equals(want));
		},
		/**
		 * What `virsh undefine --nvram --tpm` takes with a machine: the NVRAM file its definition names, whatever that is called, and
		 * its whole TPM folder (with what is beside the files there), or the one the definition names. The files the helper tags with
		 * the UUID in the NVRAM folder stay, as on a real box.
		 */
		undefine(uuid: string, xml: string) {
			const nvram = /<nvram\b[^>]*>([^<]+)</.exec(xml)?.[1];
			if (nvram) rmSync(here(nvram), { force: true });
			const tpm = /<backend\b[^>]*>\s*<source\b[^>]*path='([^']+)'/.exec(xml);
			rmSync(tpm?.[1] ? here(tpm[1]) : join(swtpmDir, uuid), {
				recursive: true,
				force: true,
			});
		},
		/** A file of libvirt's NVRAM or TPM folder by its path on the box, under any name (neod's helper may not know it). */
		file: {
			put(path: string, data: string) {
				mkdirSync(dirname(here(path)), { recursive: true });
				writeFileSync(here(path), Buffer.from(data, "base64"));
			},
			get: (path: string): string | null =>
				existsSync(here(path))
					? readFileSync(here(path)).toString("base64")
					: null,
		},
		/** neod's folder for the older files cannot be used (the real helper refuses it: others may enter), or can again. */
		asideBroken(on: boolean) {
			chmodSync(keptDir, on ? 0o755 : 0o700);
		},
		/** The machine runs (libvirt's status file is there) or has stopped again. */
		running(name: string, on: boolean) {
			const file = join(runDir, `${name}.xml`);
			if (on) writeFileSync(file, "<domstatus/>");
			else rmSync(file, { force: true });
		},
		dispose() {
			rmSync(root, { recursive: true, force: true });
		},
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
	bh.state.set(uuid, { nvram: NVRAM, tpm: TPM }, NAME);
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
			bh.dispose();
		},
	};
}
