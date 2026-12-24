import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { NeoError } from "@neo/shared";
import { afterEach, describe, expect, test, vi } from "vitest";
import { finished } from "../backups/test-rig.js";
import {
	type MoveRig,
	MV,
	moveRig,
	NVRAM,
	restartedRecovery,
	TPM,
} from "./move-rig.js";
import { startOriginalDelete } from "./move-start.js";

// Going back, deleting the original, and what protects the original while it is kept (second box, phase 2, milestone 3).

let m: MoveRig;
afterEach(() => m.dispose());

const DISK = `${MV}-disk0.qcow2`;
const NVRAM_OTHER = Buffer.from("NVRAM-OF-ANOTHER-MACHINE").toString("base64");
const names = async (vm: MoveRig["src"]) =>
	(await vm.volumes("neo-vms")).map((v) => v.name);
const moved = async (running = false) => {
	m = await moveRig({ running });
	const view = await finished(m.rig.jobs, (await m.move()).jobId);
	expect(view.state, view.message).toBe("succeeded");
};
const recovery = () => restartedRecovery(m);
const never = () => new Promise<void>(() => {});
function at(vm: object, method: string, hook: () => void | Promise<void>) {
	const target = vm as Record<string, (...a: unknown[]) => Promise<unknown>>;
	const real = target[method]?.bind(vm) as (
		...a: unknown[]
	) => Promise<unknown>;
	let hit = false;
	target[method] = async (...args: unknown[]) => {
		if (!hit) {
			hit = true;
			await hook();
		}
		return real(...args);
	};
}

describe("going back", () => {
	test("the original is defined again with its UUID and MAC, the copy and its disks are gone, the firmware of the original was never touched", async () => {
		await moved();
		const mac = (await m.dst.get(MV))?.nics.map((n) => n.mac);
		const view = await finished(m.rig.jobs, (await m.moveBack()).jobId);
		expect(view.state, view.message).toBe("succeeded");
		expect(await m.src.get(MV)).toMatchObject({ id: m.uuid, state: "stopped" });
		expect((await m.src.get(MV))?.nics.map((n) => n.mac)).toEqual(mac);
		expect(await m.dst.get(MV)).toBeNull();
		expect(await names(m.dst)).toEqual([]);
		expect(await names(m.src)).toContain(DISK);
		expect(m.rig.machines.originals.get(m.uuid)).toBeNull();
		expect(m.srcHelper.state.get(m.uuid)).toMatchObject({
			nvram: NVRAM,
			tpm: TPM,
		});
	});

	test("a machine that ran is shut down on the target the normal way and started again on its first box", async () => {
		await moved(true);
		expect(await m.dst.get(MV)).toMatchObject({ state: "running" });
		const view = await finished(m.rig.jobs, (await m.moveBack()).jobId);
		expect(view.state, view.message).toBe("succeeded");
		expect(await m.src.get(MV)).toMatchObject({ state: "running" });
		expect(await m.dst.get(MV)).toBeNull();
	});

	test("an original whose disk is gone cannot be gone back to: nothing is deleted on the target", async () => {
		await moved();
		await m.src.deleteVolume("neo-vms", DISK);
		const view = await finished(m.rig.jobs, (await m.moveBack()).jobId);
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(/not on .* any more/);
		expect(await m.dst.get(MV)).not.toBeNull();
		expect(await names(m.dst)).toContain(DISK);
		expect(m.rig.machines.originals.get(m.uuid)).toMatchObject({
			state: "kept",
		});
	});

	test("a machine on the target that does not shut down keeps running and the move stays as it was", async () => {
		await moved(true);
		const real = m.dst.power.bind(m.dst);
		m.dst.power = async (name, action) =>
			action === "shutdown" ? undefined : real(name, action);
		const view = await finished(m.rig.jobs, (await m.moveBack()).jobId);
		expect(view.state).toBe("failed");
		expect(await m.dst.get(MV)).toMatchObject({ state: "running" });
		expect(await m.src.get(MV)).toBeNull();
		expect(m.rig.machines.originals.get(m.uuid)).toMatchObject({
			state: "kept",
		});
	});

	test("a panel that dies after the copy was deleted: the recovery defines the original again", async () => {
		await moved();
		let reached = false;
		at(m.src, "defineXml", () => {
			reached = true;
			return never();
		});
		await m.moveBack();
		await vi.waitFor(() => expect(reached).toBe(true), { timeout: 5_000 });
		// the copy is gone and the original is not defined yet: the row says where it stood
		expect(await m.dst.get(MV)).toBeNull();
		expect(await m.src.get(MV)).toBeNull();
		expect(m.rig.machines.originals.get(m.uuid)).toMatchObject({
			state: "going-back",
		});
		await recovery().sweep();
		expect(await m.src.get(MV)).toMatchObject({ id: m.uuid });
		expect(m.rig.machines.originals.get(m.uuid)).toBeNull();
	});

	test("a panel that dies while a running machine goes back: it is left off, and Home says so", async () => {
		await moved(true);
		let reached = false;
		at(m.src, "defineXml", () => {
			reached = true;
			return never();
		});
		await m.moveBack();
		await vi.waitFor(() => expect(reached).toBe(true), { timeout: 5_000 });
		const restarted = recovery();
		await restarted.sweep();
		expect((await m.src.get(MV))?.state).toBe("stopped");
		expect(restarted.attention().map((item) => item.id)).toContain(
			`machine-move-off:${m.uuid}`,
		);
	});

	test("a move to the other box can be asked again after going back", async () => {
		await moved();
		await finished(m.rig.jobs, (await m.moveBack()).jobId);
		// libvirt takes the UEFI and TPM files with the copy (`undefine --nvram --tpm`, the rig does the same)
		expect(m.dstHelper.state.get(m.uuid)).toBeUndefined();
		const view = await finished(m.rig.jobs, (await m.move()).jobId);
		expect(view.state, view.message).toBe("succeeded");
		expect(await m.dst.get(MV)).not.toBeNull();
	});

	/**
	 * From here on the panel's list hears of nothing by itself (events reach it with a delay, on a slow machine a long one): what it
	 * says is what the job made sure of before it ended.
	 */
	async function eventsAreLate(): Promise<void> {
		const machines = m.rig.machines as unknown as {
			onDriverEvent: () => void;
			debounce: unknown;
		};
		machines.onDriverEvent = () => {};
		await vi.waitFor(() => expect(machines.debounce).toBeNull());
		await m.rig.machines.refresh();
	}
	const listedBox = () =>
		m.rig.machines.list().find((x) => x.name === MV)?.box ?? null;

	test("when a move or going back is done, the list has the machine where it is, so the next one can be asked at once", async () => {
		m = await moveRig();
		await eventsAreLate();
		await finished(m.rig.jobs, (await m.move()).jobId);
		expect(listedBox()).toBe(m.dstBox);
		await finished(m.rig.jobs, (await m.moveBack()).jobId);
		expect(listedBox()).toBe(m.srcBox);
		const view = await finished(m.rig.jobs, (await m.move()).jobId);
		expect(view.state, view.message).toBe("succeeded");
	});

	test("a move that fails and is undone leaves the list with the machine on its first box too", async () => {
		m = await moveRig();
		await eventsAreLate();
		at(m.box.driver as never, "defineXml", async () => {
			// the list is read while the machine is on neither box
			await m.rig.machines.refresh();
			throw new NeoError("INTERNAL", "the definition was refused");
		});
		const view = await finished(m.rig.jobs, (await m.move()).jobId);
		expect(view.state).toBe("failed");
		expect(listedBox()).toBe(m.srcBox);
	});

	test("UEFI or TPM files on the target that belong to a machine defined there are not written over: the move is refused before anything is touched", async () => {
		m = await moveRig();
		// another machine of that name on box 2, with its own NVRAM file (the panel's checks are passed by, as with a list that is old)
		await m.dst.createVolume("neo-vms", "other-disk0.qcow2", 2 ** 20, "qcow2");
		const other = await m.src.dumpXml(MV);
		await m.dst.defineXml(
			other
				.replace(
					/<uuid>[^<]+<\/uuid>/,
					"<uuid>11111111-2222-4333-8444-555555555555</uuid>",
				)
				.replaceAll(`${MV}-disk0.qcow2`, "other-disk0.qcow2"),
			"create",
		);
		const theirs = { nvram: NVRAM_OTHER, tpm: null };
		m.dstHelper.state.set(m.uuid, theirs, MV);
		const job = await m.rig.jobs.start("machine.move", {
			name: MV,
			uuid: m.uuid,
			from: m.srcBox,
			to: m.dstBox,
			backup: false,
		});
		const view = await finished(m.rig.jobs, job.id);
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(
			/UEFI or TPM files of mv-1 that belong to a machine defined there/,
		);
		expect(m.dstHelper.state.get(m.uuid)).toEqual(theirs);
		expect(m.dstHelper.steps).toEqual([]);
		expect(m.rig.machines.originals.get(m.uuid)).toBeNull();
		expect(await m.src.get(MV)).not.toBeNull();
	});
});

describe("the original while it is kept", () => {
	test("its name and its UUID are taken: nothing on box 1 can be created under them", async () => {
		await moved();
		expect(m.rig.machines.isReserved(MV)).toBe(true);
		expect(m.rig.machines.originals.uuidReserved(m.uuid)).toBe(true);
	});

	test("deleting the machine on the other box does not delete the original", async () => {
		await moved();
		await m.dst.deleteMachine(MV, { deleteDisks: true });
		expect(await names(m.src)).toContain(DISK);
		expect(m.rig.machines.originals.get(m.uuid)).toMatchObject({
			state: "kept",
		});
	});

	test("the firmware state of the original stays where it was", async () => {
		await moved();
		expect(m.srcHelper.state.get(m.uuid)).toMatchObject({
			nvram: NVRAM,
			tpm: TPM,
		});
	});
});

describe("deleting the original", () => {
	test("its disks go, the machine on the other box stays, the name is free again", async () => {
		await moved();
		await startOriginalDelete(m.startDeps, { uuid: m.uuid });
		expect(await names(m.src)).toEqual([]);
		expect(await m.dst.get(MV)).not.toBeNull();
		expect(m.rig.machines.originals.get(m.uuid)).toBeNull();
		expect(m.rig.machines.isReserved(MV)).toBe(false);
	});

	test("a disk that a machine uses is never deleted", async () => {
		await moved();
		m.src.volumeHolders = async () => ["another-machine"];
		await expect(
			startOriginalDelete(m.startDeps, { uuid: m.uuid }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(await names(m.src)).toContain(DISK);
		expect(m.rig.machines.originals.get(m.uuid)).toMatchObject({
			state: "kept",
		});
	});

	test("a machine of that name defined on box 1 again makes it no original: nothing is deleted", async () => {
		await moved();
		const row = m.rig.machines.originals.get(m.uuid);
		await m.src.defineXml(row?.xml as string, "create");
		await expect(
			startOriginalDelete(m.startDeps, { uuid: m.uuid }),
		).rejects.toBeInstanceOf(NeoError);
		expect(await names(m.src)).toContain(DISK);
	});

	test("an original of a move that is not finished is not deleted", async () => {
		m = await moveRig();
		m.rig.machines.originals.begin({
			uuid: m.uuid,
			name: MV,
			fromBox: m.srcBox,
			toBox: m.dstBox,
			xml: "",
			volumes: [],
			bytes: 0,
			jobId: null,
			startAfter: false,
			autostart: false,
		});
		await expect(
			startOriginalDelete(m.startDeps, { uuid: m.uuid }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(await names(m.src)).toContain(DISK);
	});

	test("a panel that dies half way: the recovery deletes the rest, and only the disks of the original", async () => {
		await moved();
		at(m.src, "deleteVolume", never);
		void startOriginalDelete(m.startDeps, { uuid: m.uuid });
		await new Promise((r) => setTimeout(r, 100));
		expect(m.rig.machines.originals.get(m.uuid)).toMatchObject({
			state: "deleting",
		});
		await recovery().sweep();
		expect(await names(m.src)).toEqual([]);
		expect(m.rig.machines.originals.get(m.uuid)).toBeNull();
		expect(await m.dst.get(MV)).not.toBeNull();
		expect(await names(m.dst)).toContain(DISK);
	});
});

describe("secrets stay out of the folders of the job", () => {
	test("the firmware state of a machine is never written to the job folder, whatever way the move ends", async () => {
		for (const fail of [false, true]) {
			m = await moveRig();
			if (fail) {
				m.dst.defineXml = async () => {
					throw new NeoError("INTERNAL", "boom");
				};
			}
			const job = await m.move();
			await finished(m.rig.jobs, job.jobId);
			const dir = m.rig.jobs.dirOf(job.jobId);
			const walk = (d: string): string[] =>
				readdirSync(d).flatMap((f) =>
					statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)],
				);
			let files: string[] = [];
			try {
				files = walk(dir);
			} catch {
				// no folder: nothing was written
			}
			for (const f of files) {
				const text = readFileSync(f, "utf8");
				expect(text).not.toContain(NVRAM);
				expect(text).not.toContain(TPM[0]?.data ?? "never");
			}
			await m.dispose();
		}
		m = await moveRig();
	});
});

/** The box does the deletion and its answer is lost: the call is made again and finds the machine gone. */
function answerLost(vm: MoveRig["dst"], method: "deleteMachine" | "retire") {
	const target = vm as unknown as Record<
		string,
		(...a: unknown[]) => Promise<unknown>
	>;
	const real = target[method]?.bind(vm) as (
		...a: unknown[]
	) => Promise<unknown>;
	target[method] = async (...args: unknown[]) => {
		target[method] = real;
		await real(...args);
		throw new NeoError("UNAVAILABLE", "the box went away");
	};
}

describe("a delete that is asked again after its answer was lost", () => {
	test("going back reads the machine that is gone as deleted", async () => {
		await moved();
		answerLost(m.dst, "deleteMachine");
		const view = await finished(m.rig.jobs, (await m.moveBack()).jobId);
		expect(view.state, view.message).toBe("succeeded");
		expect(await m.src.get(MV)).not.toBeNull();
		expect(await names(m.dst)).toEqual([]);
	});

	test("so does taking a move back", async () => {
		m = await moveRig({});
		m.dstHelper.reject.push({
			step: "commit",
			error: new NeoError("INTERNAL", "the helper refused"),
		});
		answerLost(m.dst, "deleteMachine");
		const view = await finished(m.rig.jobs, (await m.move()).jobId);
		expect(view.state).toBe("failed");
		expect(view.message).not.toMatch(/not taken back|does not exist|stays off/);
		expect(await m.src.get(MV)).not.toBeNull();
		expect(await m.dst.get(MV)).toBeNull();
		expect(m.rig.machines.originals.get(m.uuid)).toBeNull();
	});
});

describe("a machine's colour and a move", () => {
	const colour = () =>
		m.rig.machines.list().find((x) => x.id === m.uuid)?.color;

	test("stays through the move, going back, and deleting the original", async () => {
		m = await moveRig();
		m.rig.machines.setColor(m.uuid, "#a1b2c3");
		const moved = await m.move();
		expect((await finished(m.rig.jobs, moved.jobId)).state).toBe("succeeded");
		await m.rig.machines.refresh();
		expect(colour()).toBe("#a1b2c3");
		// while a move keeps an original, the machine can come back: its colour is kept
		m.rig.machines.forgetColor(m.uuid);
		expect(colour()).toBe("#a1b2c3");
		await startOriginalDelete(m.startDeps, { uuid: m.uuid });
		await m.rig.machines.refresh();
		expect(colour()).toBe("#a1b2c3");
		// no original is left: a delete of the machine takes the colour
		m.rig.machines.forgetColor(m.uuid);
		expect(colour()).toBeNull();
	});

	test("comes back with the machine when the move is taken back", async () => {
		m = await moveRig();
		m.rig.machines.setColor(m.uuid, "sand");
		const moved = await m.move();
		await finished(m.rig.jobs, moved.jobId);
		const back = await m.moveBack();
		expect((await finished(m.rig.jobs, back.jobId)).state).toBe("succeeded");
		await m.rig.machines.refresh();
		expect(colour()).toBe("sand");
	});
});
