import { afterEach, describe, expect, test } from "vitest";
import { b64 } from "../backups/box-test-helper.js";
import { finished } from "../backups/test-rig.js";
import { moveChecks } from "./move.js";
import {
	type MoveRig,
	MV,
	moveRig,
	NVRAM,
	restartedRecovery,
} from "./move-rig.js";

// UEFI variables and TPM state that are not where neod's helper looks: raw variables (`<name>_VARS.fd`), the file of an older name, a TPM
// folder of its own. libvirt deletes what the definition names, the helper would not have moved it and keeps no copy of it. New moves
// are refused with what to do; the copy of a machine that was moved before is taken out of libvirt with its files left where they are.

let m: MoveRig;
afterEach(async () => {
	await m?.dispose();
});

const DIR = "/var/lib/libvirt/qemu/nvram";
const RAW = `${DIR}/${MV}_VARS.fd`;
const OLD_NAME = `${DIR}/web-old_VARS.qcow2`;
const DISK = `${MV}-disk0.qcow2`;
const ONLY = b64("THE-ONLY-GOOD-UEFI-VARIABLES");

const rowOf = () => m.rig.machines.originals.get(m.uuid);
const names = async (vm: MoveRig["src"]) =>
	(await vm.volumes("neo-vms")).map((v) => v.name);
const logOf = (jobId: string) =>
	m.rig.jobs.logLines(jobId, 0, 500, true).lines.join("\n");
const firmwareCheck = async () =>
	(await moveChecks(m.startDeps, { name: MV, to: m.dstBox })).checks.find(
		(c) => c.id === "firmware",
	);

describe("a new move is refused, and says what to do", () => {
	test.each([
		["raw variables", { nvram: RAW }, RAW],
		["the file of an older name", { nvram: OLD_NAME }, OLD_NAME],
		["a file somewhere else", { nvram: "/srv/vars.qcow2" }, "/srv/vars.qcow2"],
	])("%s", async (_what, place, path) => {
		m = await moveRig();
		m.src.setFirmwarePlace(MV, place);
		const check = await firmwareCheck();
		expect(check).toMatchObject({ ok: false });
		expect(check?.text).toBe(
			`neod cannot move the UEFI and TPM state of this machine: its UEFI variables are in ${path}`,
		);
		expect(check?.fix).toBe(
			`Give the machine its UEFI variables as ${DIR}/${MV}_VARS.qcow2 (docs/second-box.md, "A machine whose UEFI file has another name"), and try again`,
		);
		await expect(m.move()).rejects.toThrow(/its UEFI variables are in/);
		expect(await m.src.get(MV)).toMatchObject({ id: m.uuid });
		expect(rowOf()).toBeNull();
	});

	test.each([
		[
			"a TPM folder with another UUID",
			"<backend type='emulator' version='2.0'><source type='dir' path='/var/lib/libvirt/swtpm/other/tpm2'/></backend>",
			"its TPM state is in /var/lib/libvirt/swtpm/other/tpm2",
		],
		[
			"a TPM 1.2",
			"<backend type='emulator' version='1.2'/>",
			"its TPM has version 1.2",
		],
	])("%s", async (_what, tpm, said) => {
		m = await moveRig({ tpm: true });
		m.src.setFirmwarePlace(MV, { tpm });
		const check = await firmwareCheck();
		expect(check).toMatchObject({ ok: false });
		expect(check?.text).toContain(said);
		expect(check?.fix).toContain("remove the TPM from the machine");
	});

	test("the definition changed after the check: the job refuses before it shuts the machine down", async () => {
		m = await moveRig({ running: true });
		// asked after the checks and before the job
		m.startDeps.restoreOpen = () => {
			m.src.setFirmwarePlace(MV, { nvram: RAW });
			return false;
		};
		const { jobId } = await m.move();
		const view = await finished(m.rig.jobs, jobId);
		expect(view.state).toBe("failed");
		expect(view.message).toContain(`its UEFI variables are in ${RAW}`);
		expect(await m.src.get(MV)).toMatchObject({ state: "running" });
		expect(rowOf()).toBeNull();
	});
});

describe("a machine that was cloned names the file of the one it came from as its template", () => {
	const template = `${DIR}/web_VARS.qcow2`;

	test("it moves: the other box gets the stock template, the original keeps its own definition", async () => {
		m = await moveRig();
		m.src.setFirmwarePlace(MV, { template });
		expect(await firmwareCheck()).toMatchObject({ ok: true });
		const view = await finished(m.rig.jobs, (await m.move()).jobId);
		expect(view.state, view.message).toBe("succeeded");
		expect(await m.dst.dumpXml(MV)).not.toContain(template);
		expect(rowOf()?.xml).toContain(template);
	});
});

/** A move as it could be made before the rule: done, and then the definition on box 2 names another file, which holds the only good state. */
async function movedBefore(
	place: { nvram?: string; tpm?: string },
	path: string,
	opts: Parameters<typeof moveRig>[0] = {},
): Promise<void> {
	m = await moveRig(opts);
	const view = await finished(m.rig.jobs, (await m.move()).jobId);
	expect(view.state, view.message).toBe("succeeded");
	m.dst.setFirmwarePlace(MV, place);
	m.dstHelper.file.put(path, ONLY);
}
const TPM_PATH = "/var/lib/libvirt/swtpm/other/tpm2";
const SHAPES = [
	["raw variables", { nvram: RAW }, RAW, {}],
	["the file of an older name", { nvram: OLD_NAME }, OLD_NAME, {}],
	[
		"a TPM folder of its own",
		{
			tpm: `<backend type='emulator' version='2.0'><source type='dir' path='${TPM_PATH}'/></backend>`,
		},
		`${TPM_PATH}/tpm2-00.permall`,
		{ tpm: true },
	],
] as const;

describe("a machine that was moved before: go back", () => {
	test.each(SHAPES)(
		"%s: the copy goes, its files stay where they are, and the log says so",
		async (_what, place, path, opts) => {
			await movedBefore(place, path, opts);
			const { jobId } = await m.moveBack();
			const view = await finished(m.rig.jobs, jobId);
			expect(view.state, view.message).toBe("succeeded");
			expect(view.result).toMatchObject({ stay: true });
			expect(await m.src.get(MV)).toMatchObject({ id: m.uuid });
			expect(await m.dst.get(MV)).toBeNull();
			expect(await names(m.dst)).not.toContain(DISK);
			expect(m.dstHelper.file.get(path)).toBe(ONLY);
			expect(logOf(jobId)).toContain(
				`The UEFI and TPM files of ${MV} were not deleted: they stay on box 2 where they are`,
			);
			expect(rowOf()).toBeNull();
		},
	);

	test("the copy was renamed by hand since: its file has the name of the move, a copy is kept as ever", async () => {
		m = await moveRig();
		await finished(m.rig.jobs, (await m.move()).jobId);
		const xml = await m.dst.dumpXml(MV);
		await m.dst.retire(MV);
		await m.dst.defineXml(
			xml.replace(`<name>${MV}</name>`, "<name>mv-new</name>"),
			"create",
		);
		await m.composite.list();
		const view = await finished(m.rig.jobs, (await m.moveBack()).jobId);
		expect(view.state, view.message).toBe("succeeded");
		expect(view.result).toMatchObject({
			kept: expect.stringContaining(m.uuid),
		});
		expect(view.result).not.toHaveProperty("stay");
		expect(m.dstHelper.asideHolds(NVRAM, m.uuid)).toBe(true);
		expect(await m.dst.get("mv-new")).toBeNull();
	});

	test("the copy runs and has snapshots: refused before it is shut down, with what to do", async () => {
		await movedBefore({ nvram: RAW }, RAW, { running: true });
		const real = m.dst.get.bind(m.dst);
		m.dst.get = async (name) => {
			const found = await real(name);
			return found && { ...found, snapshotCount: 1 };
		};
		const view = await finished(m.rig.jobs, (await m.moveBack()).jobId);
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(/has snapshots .* Delete the snapshots first/);
		expect(await real(MV)).toMatchObject({ state: "running" });
		expect(rowOf()?.state).toBe("kept");
	});

	test("box 2 refuses to let the machine go: it stays as it was, and going back can be asked for again", async () => {
		await movedBefore({ nvram: RAW }, RAW);
		const retire = m.dst.retire.bind(m.dst);
		m.dst.retire = () => Promise.reject(new Error("a saved state is there"));
		const view = await finished(m.rig.jobs, (await m.moveBack()).jobId);
		expect(view.state).toBe("failed");
		expect(rowOf()?.state).toBe("kept");
		expect(await names(m.dst)).toContain(DISK);
		m.dst.retire = retire;
		const again = await finished(m.rig.jobs, (await m.moveBack()).jobId);
		expect(again.state, again.message).toBe("succeeded");
		expect(m.dstHelper.file.get(RAW)).toBe(ONLY);
	});
});

describe("a machine that was moved before: the move is taken back", () => {
	test.each(SHAPES)(
		"%s: the copy goes, its files stay where they are",
		async (_what, place, path, opts) => {
			await movedBefore(place, path, opts);
			// as a panel that died in the undo left it
			m.rig.machines.originals.update(m.uuid, { state: "undoing" });
			await restartedRecovery(m, {
				relist: () => m.rig.machines.refresh(),
			}).sweep();
			expect(rowOf()).toBeNull();
			expect(await m.dst.get(MV)).toBeNull();
			expect(await m.src.get(MV)).toMatchObject({ id: m.uuid });
			expect(await names(m.dst)).not.toContain(DISK);
			expect(m.dstHelper.file.get(path)).toBe(ONLY);
		},
	);
});
