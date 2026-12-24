import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { OwnerStep, qcow2Header } from "@neo/host";
import { NeoError, type RestoreInput } from "@neo/shared";
import { afterEach, describe, expect, test, vi } from "vitest";
import { addMachine } from "../agent/test-rig.js";
import {
	fill,
	GIB,
	NAME,
	OTHER,
	type StreamRig,
	sha,
	streamRig,
} from "./box-stream-rig.js";
import { startRestore } from "./restore.js";
import { finished } from "./test-rig.js";

// Backups of a machine on box 2 into the repository, read where the disks lie: which way is taken, what stays on which computer,
// the recovery of a layer that was left behind, and the restore of what was made this way.

let s: StreamRig;
afterEach(async () => {
	vi.restoreAllMocks();
	await s.dispose();
});

const volumes = async () =>
	(await s.th.box.vm.volumes("neo-vms")).map((v) => v.name);
const items = () => s.rig.backups.attention();
const merged = () =>
	vi.waitFor(async () => {
		expect(await s.left()).toBe(0);
		expect(await s.layered()).toBe(false);
	});

describe("a machine of box 2, read where its disks lie", () => {
	test("running: one snapshot per disk and a head, nothing is copied on box 2, no layer stays", async () => {
		s = await streamRig({ disks: 2 });
		const copy = vi.spyOn(s.th.box.vm, "backupDisk");
		// room for the head only on box 1: no disk is put down there
		s.rig.world.stagingFree = GIB;
		const made = await s.backup();
		expect(made).toMatchObject({ state: "succeeded", note: null });
		expect(s.heads()).toBe(1);
		expect(s.manifest().disks.map((d) => d.sha256)).toEqual(s.content.map(sha));
		expect(s.manifest().consistent).toBe("crash-consistent");
		expect(copy).not.toHaveBeenCalled();
		expect(
			(await volumes()).filter((v) => v.startsWith("neo-backup-")),
		).toEqual([]);
		expect(s.layers.started).toHaveLength(1);
		expect(await s.left()).toBe(0);
		expect(await s.layered()).toBe(false);
		expect(items()).toEqual([]);
	});

	test("off: read straight, without a layer", async () => {
		s = await streamRig({ running: false });
		const made = await s.backup();
		expect(made).toMatchObject({ state: "succeeded", note: null });
		expect(s.manifest().consistent).toBe("stopped");
		expect(s.manifest().disks[0]?.sha256).toBe(sha(s.content[0] as Buffer));
		expect(s.layers.started).toHaveLength(0);
	});
});

const COPIED = "Copied the old way (needs a full copy on box 2): ";

describe("the machines that are still copied", () => {
	test.each([
		[
			"a paused one",
			() => s.th.box.vm.power(NAME, "pause"),
			`${NAME} is paused`,
		],
		[
			"one with snapshots of its own",
			() =>
				s.th.box.vm.createSnapshot(NAME, {
					snapshot: "mine",
					description: "",
					memory: false,
				}),
			`${NAME} has snapshots of its own; this backup copies the whole disk the old way`,
		],
		[
			"one whose disk needs a base image",
			async () => {
				const detail = await s.th.box.vm.get(NAME);
				const head = qcow2Header({
					backing: "cloud.qcow2",
					backingFormat: "qcow2",
				});
				const { Readable } = await import("node:stream");
				await s.th.box.vm.createVolume("neo-vms", "cloud.qcow2", GIB, "qcow2");
				await s.th.box.vm.writeVolume(
					"neo-vms",
					detail?.disks[0]?.volume as string,
					head.length,
					Readable.from([head]),
				);
			},
			`The disk vda of ${NAME} cannot be backed up this way: it needs a backing file`,
		],
	])("%s, and its row says why", async (_what, make, why) => {
		s = await streamRig();
		await make();
		await s.rig.machines.refresh();
		const made = await s.backup();
		expect(made.state, made.message).toBe("succeeded");
		expect(made.note).toBe(`${COPIED}${why}`);
		expect(s.layers.started).toHaveLength(0);
	});

	test("a stopped one with a raw disk", async () => {
		s = await streamRig({ running: false });
		const real = s.th.box.vm.get.bind(s.th.box.vm);
		vi.spyOn(s.th.box.vm, "get").mockImplementation(async (name) => {
			const detail = await real(name);
			return detail
				? {
						...detail,
						disks: detail.disks.map((d) => ({ ...d, format: "raw" as const })),
					}
				: detail;
		});
		await s.rig.machines.refresh();
		const made = await s.backup();
		// a stopped machine's disk comes straight over: the full copy is here
		expect(made.note).toBe(
			`Copied the old way (needs a full copy on this host): the disk vda of ${NAME} is not a qcow2 image in neod's machine storage`,
		);
	});

	test("an agent without layer units", async () => {
		s = await streamRig({ units: false });
		const made = await s.backup();
		expect(made.state, made.message).toBe("succeeded");
		expect(made.note).toBe(
			`${COPIED}Direct backups are not offered on this computer`,
		);
	});

	test("an agent that does not know the operations", async () => {
		s = await streamRig({
			agentOps: (real) => {
				const { "vm.layer.support": _def, ...defs } = real.defs;
				const { "vm.layer.support": _handler, ...handlers } = real.handlers;
				return { ...real, defs, handlers } as typeof real;
			},
		});
		const made = await s.backup();
		expect(made.state, made.message).toBe("succeeded");
		expect(made.note).toBe(
			`${COPIED}neod on box 2 does not know direct backups yet`,
		);
		expect(s.layers.started).toHaveLength(0);
	});

	test("a backup into a plain folder", async () => {
		s = await streamRig();
		s.rig.world.repo = "unset";
		const started = await s.rig.backups.run({
			name: NAME,
			target: { mount: "nas", folder: "neo-backups/vms" },
		});
		const view = await finished(s.rig.jobs, started.jobId);
		expect(view.state, view.message).toBe("succeeded");
		expect(s.layers.started).toHaveLength(0);
	});
});

describe("another copy in box 2's storage", () => {
	/** Holds the job until `go`, so that what fails from then on is the unit's. */
	async function atStart(failing: () => boolean) {
		let go: () => void = () => {};
		s.rig.gate.wait = new Promise<void>((r) => {
			go = r;
		});
		const started = await s.rig.backups.run({ name: NAME });
		s.rig.jobs.watch(started.jobId, (view) => said.add(view.message));
		const real = s.th.box.vm.volumes.bind(s.th.box.vm);
		vi.spyOn(s.th.box.vm, "volumes").mockImplementation(async (pool) => {
			if (failing()) throw new NeoError("UNAVAILABLE", "the pool is busy");
			return real(pool);
		});
		go();
		s.rig.gate.wait = null;
		return await finished(s.rig.jobs, started.jobId);
	}

	const patient = { rig: { busyWait: { maxMs: 10_000, pollMs: 10 } } };
	/** Every progress line the job showed. */
	const said = new Set<string>();

	test("is waited for: the layer is asked for again with the same run", async () => {
		s = await streamRig(patient);
		let refused = 0;
		const view = await atStart(() => refused++ < 3);
		expect(view.state, view.message).toBe("succeeded");
		// the box's own reason, not one cause for every refusal that passes
		expect(said).toContain(
			"Waiting for box 2: The machine storage of this computer could not be refreshed (is another copy running?), so no layer was made. Try again when it is done",
		);
		expect(s.layers.started.length).toBeGreaterThan(1);
		expect(new Set(s.layers.started.map((u) => u.id)).size).toBe(1);
		expect(await s.left()).toBe(0);
	});

	test("but not for ever: the run fails with the reason, and the next one works", async () => {
		s = await streamRig();
		const view = await atStart(() => true);
		expect(view).toMatchObject({
			state: "failed",
			message:
				"On box 2: The machine storage of this computer could not be refreshed (is another copy running?), so no layer was made. Try again when it is done",
		});
		expect(s.heads()).toBe(0);
		expect(await s.left()).toBe(0);
		vi.restoreAllMocks();
		expect((await s.backup()).state).toBe("succeeded");
	});

	// libvirt counts a download as a copy in the pool while it opens it: two machines of box 2 at once meet there
	test("two machines of box 2 at the same time are both backed up", async () => {
		s = await streamRig({ ...patient, names: [NAME, OTHER] });
		let opening = 0;
		let refused = 0;
		let opened: () => void = () => {};
		const reading = new Promise<void>((r) => {
			opened = r;
		});
		const read = s.th.box.vm.readVolume.bind(s.th.box.vm);
		vi.spyOn(s.th.box.vm, "readVolume").mockImplementation(
			async (pool, name, opts) => {
				if (name.startsWith(NAME) && opts?.signal && s.layers.started.length) {
					opening += 1;
					opened();
					await new Promise((r) => setTimeout(r, 100));
					opening -= 1;
				}
				return read(pool, name, opts);
			},
		);
		const list = s.th.box.vm.volumes.bind(s.th.box.vm);
		vi.spyOn(s.th.box.vm, "volumes").mockImplementation(async (pool) => {
			if (opening > 0) {
				refused += 1;
				throw new NeoError("UNAVAILABLE", "the pool is busy");
			}
			return list(pool);
		});
		const first = s.backup(NAME);
		await reading;
		const second = s.backup(OTHER);
		const done = await Promise.all([first, second]);
		expect(done.map((d) => [d.state, d.message])).toEqual([
			["succeeded", expect.any(String)],
			["succeeded", expect.any(String)],
		]);
		expect(refused).toBeGreaterThan(0);
		expect(s.heads()).toBe(2);
		expect(await s.left()).toBe(0);
	});
});

describe("the repository password", () => {
	test("never reaches box 2: not in a request, a unit, or a file there", async () => {
		s = await streamRig();
		const sent: unknown[] = [];
		const connection = s.th.box.connection as unknown as Record<
			string,
			(...args: unknown[]) => unknown
		>;
		for (const name of ["request", "call", "stream", "streamWithResult"]) {
			const real = connection[name]?.bind(s.th.box.connection);
			if (!real) throw new Error(`no ${name}`);
			connection[name] = (...args) => {
				sent.push(args);
				return real(...args);
			};
		}
		expect((await s.backup()).state).toBe("succeeded");
		const files = (dir: string): string[] =>
			readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
				e.isDirectory()
					? files(join(dir, e.name))
					: [readFileSync(join(dir, e.name), "latin1")],
			);
		const all = [
			JSON.stringify(sent, (_key, value) =>
				value?.type === "Buffer" ? Buffer.from(value.data).toString() : value,
			),
			JSON.stringify(s.layers.started),
			...files(s.layers.deps.jobsRoot),
		].join("\n");
		// the look is at what was really sent
		expect(all).toContain("vm.layer.begin");
		expect(all).toContain("vm.volume.read");
		const password = s.rig.restic?.repo?.password as string;
		expect(password).toHaveLength(43);
		for (const secret of [password, "RESTIC_", "restic.password", "restic.env"])
			expect(all).not.toContain(secret);
	});
});

describe("a layer that was left behind on box 2", () => {
	/** A unit that died with its layer in place. */
	async function leftOver() {
		await s.th.box.driver.beginBackupSnapshot(NAME, "deadbeef0000", ["vda"]);
		s.layers.kill("deadbeef0000");
		await s.rig.machines.refresh();
		expect(await s.left()).toBe(1);
	}

	test("the next backup is refused and starts the merge; after it the backup works", async () => {
		s = await streamRig();
		await leftOver();
		await expect(s.rig.backups.run({ name: NAME })).rejects.toThrow(
			`The last backup of ${NAME} on box 2 left its working layer in place; neod merges it first. Try again in a few minutes`,
		);
		await merged();
		expect((await s.backup()).state).toBe("succeeded");
	});

	test("the machine is not exported, moved or restored over meanwhile", async () => {
		s = await streamRig();
		await leftOver();
		for (const op of ["export", "move", "restore"] as const)
			await expect(s.rig.machines.hold(NAME, op)).rejects.toThrow(
				// the machines service names a computer as its connection does
				`${NAME} on box-2 still runs`,
			);
		await s.rig.backups.recoverOverlays();
		await merged();
		(await s.rig.machines.hold(NAME, "export"))();
	});

	test("the machine of the same name on this server is not held back by it", async () => {
		s = await streamRig();
		await addMachine(s.th.local as never, NAME);
		await s.rig.machines.refresh();
		await leftOver();
		for (const op of ["export", "move", "restore"] as const) {
			(await s.rig.machines.hold(NAME, op, "local"))();
			await expect(s.rig.machines.hold(NAME, op, s.th.box.id)).rejects.toThrow(
				`${NAME} on box-2 still runs`,
			);
			// no computer named: every one that has such a machine is asked
			await expect(s.rig.machines.hold(NAME, op)).rejects.toThrow(
				`${NAME} on box-2 still runs`,
			);
		}
	});

	// a box that is connected and whose libvirt does not answer is not a box that is away
	test("a look that fails on a box that is there is said on Home, and an older merge is not said to wait for the box", async () => {
		s = await streamRig();
		await leftOver();
		vi.spyOn(s.th.box.vm, "endBackupSnapshot").mockRejectedValue(
			new NeoError("INVALID", "the disk is in use"),
		);
		await s.rig.backups.recoverOverlays();
		vi.spyOn(s.th.box.vm, "backupLayers").mockRejectedValue(
			new NeoError("UNAVAILABLE", "libvirt does not answer"),
		);
		await s.rig.backups.recoverOverlays();
		const found = (id: string) => items().find((i) => i.id === id);
		expect(found(`vm-backup-layers-unknown:${s.th.box.id}`)?.title).toBe(
			"neod cannot look for backup layers that were left behind on box 2",
		);
		expect(
			found(`vm-backup-merge-pending:${s.th.box.id}/${NAME}`)?.detail,
		).toContain("neod tries again every hour");
		// now the box goes: the merge waits for it, and the look is not blamed on libvirt any more
		s.th.box.setAway(true);
		await vi.waitFor(async () => {
			await s.rig.backups.recoverOverlays();
			expect(found(`vm-backup-layers-unknown:${s.th.box.id}`)).toBeUndefined();
			expect(
				found(`vm-backup-merge-pending:${s.th.box.id}/${NAME}`)?.detail,
			).toContain("when box 2 is connected again");
		});
	});

	test("a unit that still works on its layer is left alone", async () => {
		s = await streamRig();
		await s.th.box.driver.beginBackupSnapshot(NAME, "deadbeef0000", ["vda"]);
		await s.rig.machines.refresh();
		await s.rig.backups.recoverOverlays();
		expect(await s.left()).toBe(1);
		expect(items()).toEqual([]);
		s.layers.kill("deadbeef0000");
		await s.rig.backups.recoverOverlays();
		await merged();
	});

	test("a merge that fails is on Home with the box's name, and waits for the box while it is away", async () => {
		s = await streamRig();
		await leftOver();
		const merge = vi
			.spyOn(s.th.box.vm, "endBackupSnapshot")
			// a failure no later try of the unit mends, so it ends at once
			.mockRejectedValue(new NeoError("INVALID", "the disk is in use"));
		// as neod runs: it looks when it starts and when a computer is back
		await s.rig.backups.start();
		await s.rig.backups.recoverOverlays();
		const item = () =>
			items().find(
				(i) => i.id === `vm-backup-merge-pending:${s.th.box.id}/${NAME}`,
			);
		expect(item()?.title).toBe(
			`neod could not merge the backup layer of ${NAME} on box 2`,
		);
		expect(item()?.detail).toMatch(/neod tries again every hour/);
		s.th.box.setAway(true);
		// the connection says it a moment after the box is gone
		await vi.waitFor(() =>
			expect(s?.th.box.connection.state.link).not.toBe("online"),
		);
		await s.rig.backups.recoverOverlays();
		expect(item()?.detail).toContain(
			"neod puts it back together when box 2 is connected again",
		);
		merge.mockRestore();
		s.th.box.setAway(false);
		await merged();
		await vi.waitFor(() => expect(items()).toEqual([]));
	});

	// a computer that just started may not be able to start the unit of a merge yet
	test("a merge that fails right after a box is back is tried once more after a minute, then by the hour", async () => {
		s = await streamRig();
		await leftOver();
		const merge = vi
			.spyOn(s.th.box.vm, "endBackupSnapshot")
			.mockRejectedValue(new NeoError("INVALID", "the disk is in use"));
		// the minute timers are kept here and run by hand; every other timer runs as it does
		const real = globalThis.setTimeout;
		const minute: (() => void)[] = [];
		vi.spyOn(globalThis, "setTimeout").mockImplementation(((
			run: () => void,
			ms?: number,
		) => {
			if (ms !== 60_000) return real(run, ms);
			minute.push(run);
			return real(() => {}, 0);
		}) as unknown as typeof setTimeout);
		/** Merges until none was added for a while: a box that comes back says so more than once. */
		const settled = async (): Promise<number> => {
			for (let seen = -1; seen !== merge.mock.calls.length; ) {
				seen = merge.mock.calls.length;
				await new Promise((done) => real(done, 300));
			}
			return merge.mock.calls.length;
		};
		await s.rig.backups.start();
		await s.rig.backups.recoverOverlays();
		await settled();
		// a look that no `resync` brought about leaves a failed merge to the hourly one
		minute.length = 0;
		await s.rig.backups.recoverOverlays();
		expect(minute).toHaveLength(0);

		s.th.box.setAway(true);
		await vi.waitFor(() =>
			expect(s?.th.box.connection.state.link).not.toBe("online"),
		);
		s.th.box.setAway(false);
		await vi.waitFor(() => expect(minute).toHaveLength(1), { timeout: 10_000 });
		const failed = await settled();
		minute.shift()?.();
		expect(await settled()).toBe(failed + 1);
		expect(minute).toHaveLength(0);
	});

	test("a command the owner has to type is typed in box 2's Terminal", async () => {
		s = await streamRig();
		await leftOver();
		vi.spyOn(s.th.box.vm, "endBackupSnapshot").mockRejectedValue(
			new OwnerStep("Run: virsh blockjob box-vm-1 vda --abort"),
		);
		await s.rig.backups.recoverOverlays();
		expect(items().map((i) => i.detail)).toEqual([
			expect.stringContaining(
				"In the Terminal of box 2: Run: virsh blockjob box-vm-1 vda --abort",
			),
		]);
	});

	test("a long reason from the box does not push out that the backup was not kept", async () => {
		s = await streamRig();
		vi.spyOn(s.th.box.vm, "endBackupSnapshot").mockRejectedValue(
			new NeoError("INVALID", "block job failed ".repeat(50)),
		);
		const made = await s.backup();
		expect(made.state).toBe("failed");
		expect(made.message).toContain("This backup was not kept.");
		expect(made.message).toContain("block job failed");
	});

	test("a merge that needs the owner at the end of a run: no backup, and the run points to Home", async () => {
		s = await streamRig();
		vi.spyOn(s.th.box.vm, "endBackupSnapshot").mockRejectedValue(
			new OwnerStep("Run: virsh blockjob box-vm-1 vda --abort"),
		);
		const made = await s.backup();
		expect(made).toMatchObject({
			state: "failed",
			message:
				"box 2 could not merge the machine's disks yet. Home says why and what to do. This backup was not kept. The next one starts from the beginning",
		});
		expect(s.heads()).toBe(0);
		await vi.waitFor(() =>
			expect(
				items()
					.map((i) => i.detail)
					.join(),
			).toContain("In the Terminal of box 2: "),
		);
	});

	test("a machine of the same name on box 1 is not touched", async () => {
		s = await streamRig();
		await addMachine(s.th.local as never, NAME);
		await s.th.local.power(NAME, "start");
		await leftOver();
		const here = vi.spyOn(s.th.local as never, "endBackupSnapshot" as never);
		await s.rig.backups.recoverOverlays();
		await merged();
		expect(here).not.toHaveBeenCalled();
		expect(items()).toEqual([]);
	});
});

describe("restoring a backup made this way", () => {
	const restore = async (backupId: string, name: string, box: string) => {
		const started = await startRestore(s.rig.backups, {
			backupId,
			mode: "new",
			name,
			box,
			startAfter: false,
			opId: crypto.randomUUID(),
		} as RestoreInput);
		const view = await finished(s.rig.jobs, started.jobId);
		expect(view.state, view.message).toBe("succeeded");
	};
	const diskOf = async (vm: StreamRig["th"]["box"]["vm"], name: string) => {
		const volume = (await vm.get(name))?.disks[0]?.volume as string;
		const read = await vm.readVolume("neo-vms", volume);
		const all: Buffer[] = [];
		for await (const chunk of read.stream) all.push(chunk as Buffer);
		return sha(Buffer.concat(all));
	};

	test("of a machine on box 2: onto box 1 and onto box 2", async () => {
		s = await streamRig();
		const made = await s.backup();
		expect(made.note).toBeNull();
		await restore(made.id, "on-one", "local");
		await restore(made.id, "on-two", s.th.box.id);
		const want = sha(s.content[0] as Buffer);
		expect(await diskOf(s.th.local as never, "on-one")).toBe(want);
		expect(await diskOf(s.th.box.vm, "on-two")).toBe(want);
	});

	test("of a machine on box 1: onto box 1 and onto box 2", async () => {
		s = await streamRig();
		await addMachine(s.th.local as never, "here");
		const volume = (await s.th.local.get("here"))?.disks[0]?.volume as string;
		const data = await fill(s.th.local as never, volume);
		await s.rig.machines.refresh();
		const made = await s.backup("here");
		expect(made).toMatchObject({ state: "succeeded", note: null });
		await restore(made.id, "stays", "local");
		await restore(made.id, "moves", s.th.box.id);
		expect(await diskOf(s.th.local as never, "stays")).toBe(sha(data));
		expect(await diskOf(s.th.box.vm, "moves")).toBe(sha(data));
	});
});
