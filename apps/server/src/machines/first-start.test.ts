import { createMockVm } from "@neo/host";
import { type CreateMachineInput, NeoError } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { readIso } from "../../test/read-iso.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { OWN_IDENTITY, PROBE } from "../images/identity.js";
import { firstSeed, identitySeed, quietSeed } from "../images/seed.js";
import { putSeed, seedImage, seedName } from "../images/seed-volumes.js";
import { FirstStarts } from "./first-start.js";
import { permissiveGuard } from "./guard.js";
import { specFor } from "./presets.js";
import { MachineService } from "./service.js";

const UUID = "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a77";
const NAME = "vm-new";
const HASH = "$6$saltsalt$verysecretlookinghash";
const MIN = 60_000;
const QUIET = seedName(UUID);
const FIRST = seedName(UUID, true);

const done: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const end of done.splice(0)) await end();
});

type Guest = Parameters<ReturnType<typeof createMockVm>["onExec"]>[1];

async function rig(kind: "first" | "identity" = "first") {
	const vm = createMockVm();
	const clock = { now: 1_800_000_000_000 };
	const db = openDb(":memory:");
	runMigrations(db);
	const machines = new MachineService({
		driver: vm,
		db,
		clock: () => clock.now,
		guard: permissiveGuard,
	});
	const errors: string[] = [];
	const make = () =>
		new FirstStarts({
			db,
			clock: () => clock.now,
			machines,
			onError: (what, error) =>
				errors.push(`${what}: ${error instanceof Error ? error.message : ""}`),
		});
	const self = { uuid: UUID, name: NAME };
	await putSeed(
		vm,
		QUIET,
		kind === "first" ? quietSeed(self) : identitySeed(self),
	);
	if (kind === "first")
		await putSeed(
			vm,
			FIRST,
			firstSeed(self, { user: "demo", passwordHash: HASH, guestAgent: true }),
		);
	await vm.createVolume("neo-vms", `${NAME}-disk0.qcow2`, 2 ** 30, "qcow2");
	await vm.define(
		specFor(
			{
				name: NAME,
				preset: "linux",
				source: { kind: "blank" },
				vcpus: 1,
				memoryMiB: 1024,
				diskGiB: 1,
				diskBus: "virtio",
				network: { kind: "nat" },
				startAfter: false,
			} as unknown as CreateMachineInput,
			await vm.capabilities(),
			clock.now,
			UUID,
			{ seed: seedImage(UUID, kind === "first") },
		),
	);
	await machines.refresh();
	const it = {
		vm,
		db,
		clock,
		machines,
		errors,
		starts: make(),
		/** neod is started again: what it only had in memory is gone. */
		restart: () => {
			it.starts = make();
		},
		/** Time goes by, and neod looks every half minute. */
		after: async (ms: number) => {
			await machines.refresh();
			for (let left = ms; left > 0; left -= MIN / 2) {
				clock.now += Math.min(left, MIN / 2);
				await it.starts.tick();
			}
			if (ms === 0) await it.starts.tick();
		},
		/** Time goes by that neod does not see (it is off, or the clock of the host jumps). */
		unseen: async (ms: number) => {
			clock.now += ms;
			await machines.refresh();
			await it.starts.tick();
		},
		power: async (
			action: "start" | "shutdown" | "forceOff" | "pause" | "resume",
		) => {
			await vm.power(NAME, action);
			await it.after(0);
		},
		/** Every power action the machine got from now on. */
		powers: () => {
			const seen: string[] = [];
			const power = vm.power;
			vm.power = async (name, action) => {
				seen.push(action);
				await power(name, action);
			};
			return seen;
		},
		machine: () => {
			const machine = machines.list().find((m) => m.name === NAME);
			if (!machine) throw new Error("no machine");
			return machine;
		},
		says: (guest: Guest) => {
			vm.setAgent(NAME, true);
			vm.onExec(/neod-instance/, guest);
		},
		drives: async () =>
			(await vm.get(NAME))?.cdroms.map((cd) => cd.image?.volume ?? null),
		files: async () =>
			(await vm.volumes("neo-iso"))
				.map((v) => v.name)
				.filter((name) => name.startsWith("neo-seed-"))
				.sort(),
		state: () => it.starts.row(UUID)?.state,
		view: () => {
			const machine = machines.list().find((m) => m.name === NAME);
			return machine ? it.starts.view(machine) : null;
		},
	};
	it.starts.expect({
		machineUuid: UUID,
		box: "local",
		kind,
		way: "cloud-init",
	});
	vm.setAgent(NAME, false);
	done.push(async () => {
		it.starts.stop();
		await machines.stop();
		db.$client.close();
	});
	return it;
}
const probe = (
	status: string,
	o: {
		instance?: string;
		machine?: string;
		more?: string;
		systemd?: boolean;
	} = {},
) => ({
	stdout: `${status ? `status: ${status}\n` : ""}${o.more ?? ""}neod-instance: ${o.instance ?? `neod-${UUID}`}\nneod-machine: ${o.machine ?? "0123456789abcdef0123456789abcdef"}\n${o.systemd === false ? "" : "neod-init: systemd\n"}`,
});

describe("the CD with the password's hash", () => {
	test("is in a drive of its own and stays until the machine has read it", async () => {
		const r = await rig();
		await r.power("start");
		await r.after(14 * MIN);
		expect(await r.drives()).toEqual([null, FIRST]);
		expect(r.state()).toBe("waiting");
		expect(r.view()).toMatchObject({
			kind: "first",
			givenAt: 1_800_000_000_000,
		});
	});

	test("goes as soon as cloud-init says it is done", async () => {
		const r = await rig();
		r.says(probe("running"));
		await r.power("start");
		expect(await r.drives()).toEqual([null, FIRST]);
		r.says(probe("done"));
		await r.after(MIN);
		expect(await r.drives()).toEqual([null, QUIET]);
		expect(await r.files()).toEqual([QUIET]);
		expect(r.state()).toBe("confirmed");
	});

	test("goes after 15 minutes in one go without an agent, and is confirmed when the agent answers later", async () => {
		const r = await rig();
		await r.power("start");
		await r.after(15 * MIN);
		expect(await r.drives()).toEqual([null, QUIET]);
		expect(await r.files()).toEqual([QUIET]);
		expect(r.state()).toBe("given");
		r.says(probe("done"));
		await r.after(MIN);
		expect(r.state()).toBe("confirmed");
	});

	test("goes when the machine is off again after two minutes, and not after a shorter run", async () => {
		const r = await rig();
		await r.power("start");
		await r.after(MIN);
		await r.power("forceOff");
		expect(await r.drives()).toEqual([null, FIRST]);
		await r.power("start");
		await r.after(2 * MIN);
		await r.power("shutdown");
		expect(await r.drives()).toEqual([null, QUIET]);
		expect(await r.files()).toEqual([QUIET]);
		expect(r.state()).toBe("given");
	});

	test("only the time that neod saw it running counts, also over a restart of neod", async () => {
		const r = await rig();
		await r.power("start");
		await r.after(10 * MIN);
		r.restart();
		await r.unseen(60 * MIN);
		await r.after(4 * MIN);
		expect(await r.drives()).toEqual([null, FIRST]);
		await r.after(MIN);
		expect(await r.drives()).toEqual([null, QUIET]);
	});

	test("a machine that went off while neod was off is judged by what was seen of its run", async () => {
		const r = await rig();
		await r.power("start");
		await r.after(10 * MIN);
		r.restart();
		await r.vm.power(NAME, "forceOff");
		await r.unseen(MIN);
		expect(r.state()).toBe("given");
		expect(await r.files()).toEqual([QUIET]);
	});

	test("a machine that is paused, or a clock that jumps, does not lose its CD", async () => {
		const r = await rig();
		await r.power("start");
		await r.after(MIN / 2);
		await r.power("pause");
		await r.after(20 * MIN);
		await r.power("resume");
		expect(await r.drives()).toEqual([null, FIRST]);
		await r.unseen(24 * 60 * MIN);
		expect(await r.drives()).toEqual([null, FIRST]);
		await r.after(15 * MIN);
		expect(await r.drives()).toEqual([null, QUIET]);
	});

	test("ends by itself when the machine never stays on: after ten starts the CD goes and the owner reads why", async () => {
		const r = await rig();
		for (let n = 0; n < 10; n++) {
			expect(r.state()).toBe("waiting");
			await r.power("start");
			await r.after(MIN);
			await r.power("forceOff");
		}
		expect(r.view()).toMatchObject({
			state: "failed",
			reason: expect.stringMatching(/started 10 times/),
		});
		expect(await r.files()).toEqual([QUIET]);
		await r.starts.assertSettled(NAME, "a backup");
	});

	test("the owner can end it at any time: the CD goes first", async () => {
		const r = await rig();
		await r.starts.done(r.machine());
		expect(r.view()).toMatchObject({ kind: "first", state: "given" });
		expect(await r.drives()).toEqual([null, QUIET]);
		expect(await r.files()).toEqual([QUIET]);
		await r.starts.assertSettled(NAME, "a backup");
		await expect(r.starts.done(r.machine())).rejects.toThrow(/nothing left/);
	});

	test("what the owner ended is not called done later, though cloud-init has read the quiet CD", async () => {
		const r = await rig();
		await r.starts.done(r.machine());
		expect(r.view()).toMatchObject({ state: "given", way: "by-hand" });
		r.says(probe("done"));
		await r.power("start");
		await r.after(20 * MIN);
		expect(r.view()).toMatchObject({ state: "given", way: "by-hand" });
	});

	test("it stays when its CD cannot be taken out, and the owner reads how to go on", async () => {
		const r = await rig();
		await r.power("start");
		const real = r.vm.setCdrom;
		r.vm.setCdrom = async () => {
			throw new NeoError("CONFLICT", "the tray is locked");
		};
		await expect(r.starts.done(r.machine())).rejects.toThrow(
			/tray is locked.*[Ss]hut .* down/,
		);
		expect(r.state()).toBe("waiting");
		r.vm.setCdrom = real;
		await r.power("forceOff");
		await r.starts.done(r.machine());
		expect(await r.files()).toEqual([QUIET]);
	});

	test("Home speaks of a machine that was never started, too", async () => {
		const r = await rig();
		await r.unseen(23 * 60 * MIN);
		expect(r.starts.attention()).toEqual([]);
		await r.unseen(2 * 60 * MIN);
		expect(r.starts.attention()).toMatchObject([
			{ title: `${NAME} has not had its first start` },
		]);
	});

	test("a drive the machine holds on to is tried again, and Home says so after a day", async () => {
		const r = await rig();
		const real = r.vm.setCdrom;
		r.vm.setCdrom = async () => {
			throw new NeoError("CONFLICT", "the tray is locked");
		};
		await r.power("start");
		await r.after(15 * MIN);
		expect(r.state()).toBe("waiting");
		expect(await r.files()).toEqual([FIRST, QUIET]);
		expect(r.starts.attention()).toEqual([]);
		await r.after(24 * 60 * MIN);
		expect(r.starts.attention()).toMatchObject([
			{ id: `first-start:${UUID}`, level: "warn", href: `/machines/${NAME}` },
		]);
		r.vm.setCdrom = real;
		await r.power("shutdown");
		expect(await r.drives()).toEqual([null, QUIET]);
		expect(await r.files()).toEqual([QUIET]);
		expect(r.starts.attention()).toEqual([]);
	});

	test("a CD that could not be deleted is deleted at the next look", async () => {
		const r = await rig();
		const real = r.vm.deleteVolume;
		r.vm.deleteVolume = async () => {
			throw new NeoError("UNAVAILABLE", "no answer");
		};
		await r.power("start");
		await r.after(15 * MIN);
		expect(await r.drives()).toEqual([null, QUIET]);
		expect(r.state()).toBe("waiting");
		r.vm.deleteVolume = real;
		await r.after(MIN);
		expect(await r.files()).toEqual([QUIET]);
		expect(r.state()).toBe("given");
	});

	test.each([
		["there is no cloud-init", probe(""), /no cloud-init/],
		["it is switched off", probe("disabled"), /switched off/],
		[
			"it took its set-up from elsewhere",
			probe("done", { instance: "i-other" }),
			/did not take the CD/,
		],
		[
			"it failed",
			probe("error", {
				more: "detail: DataSourceNoCloud\nerrors:\n\t- user $6$ab$cd broke\n",
			}),
			/^- user … broke$/,
		],
	])("goes too when %s, and the reason is said", async (_, answer, reason) => {
		const r = await rig();
		r.says(answer);
		await r.power("start");
		expect(await r.files()).toEqual([QUIET]);
		expect(r.view()).toMatchObject({
			state: "failed",
			reason: expect.stringMatching(reason),
		});
	});

	test("nothing keeps or copies the machine before it is gone", async () => {
		const r = await rig();
		await expect(r.starts.assertSettled(NAME, "a snapshot")).rejects.toThrow(
			/still at its first start, so a snapshot has to wait/,
		);
		await r.power("start");
		r.says(probe("done"));
		await r.starts.assertSettled(NAME, "a snapshot");
		expect(await r.files()).toEqual([QUIET]);
		await r.starts.assertSettled("other", "a snapshot");
	});

	test("an ISO file in the owner's drive stays there", async () => {
		const r = await rig();
		await r.vm.createVolume("neo-iso", "tools.iso", 1024, "raw");
		await r.vm.setCdrom(NAME, null, { pool: "neo-iso", volume: "tools.iso" });
		await r.power("start");
		await r.after(15 * MIN);
		expect(await r.drives()).toEqual(["tools.iso", QUIET]);
	});
});

describe("a copy", () => {
	test("is confirmed when cloud-init is done and there is a machine ID again", async () => {
		const r = await rig("identity");
		r.says(probe("done", { machine: "" }));
		await r.power("start");
		expect(r.state()).toBe("waiting");
		r.says(probe("done"));
		await r.after(MIN);
		expect(r.view()).toMatchObject({
			state: "confirmed",
			way: "cloud-init",
			commands: [],
		});
		expect(await r.drives()).toEqual([null, QUIET]);
	});

	test("without cloud-init gets it from neod's script, the name as one argument, and one restart", async () => {
		const r = await rig("identity");
		const reboots = r.powers();
		r.says(probe(""));
		r.vm.onExec(/ssh-keygen -A/, { exitCode: 0 });
		await r.power("start");
		expect(r.vm.execLog(NAME).at(-1)).toMatchObject({
			path: "/bin/sh",
			args: ["-c", OWN_IDENTITY, "neod", NAME],
		});
		expect(r.state()).toBe("waiting");
		r.says(probe("", { machine: "" }));
		await r.after(MIN);
		expect(reboots).toEqual(["start", "reboot"]);
		r.says(probe(""));
		await r.after(MIN);
		expect(r.view()).toMatchObject({ state: "confirmed", way: "agent" });
		expect(
			r.vm.execLog(NAME).filter((e) => e.args[1] === OWN_IDENTITY),
		).toHaveLength(1);
	});

	test("is restarted once and no more when it gets no new machine ID, also over a restart of neod", async () => {
		const r = await rig("identity");
		const powers = r.powers();
		r.says(probe(""));
		r.vm.onExec(/ssh-keygen -A/, { exitCode: 0 });
		await r.power("start");
		r.says(probe("", { machine: "" }));
		await r.after(MIN);
		r.restart();
		await r.after(5 * 60 * MIN);
		expect(powers).toEqual(["start", "reboot"]);
		expect(r.view()).toMatchObject({
			state: "failed",
			reason: expect.stringMatching(/no machine ID/),
		});
		expect(r.view()?.commands.at(-1)).toBe("sudo reboot");
	});

	test("whose restart takes long is confirmed when its machine ID is there after all", async () => {
		const r = await rig("identity");
		const powers = r.powers();
		r.says(probe(""));
		r.vm.onExec(/ssh-keygen -A/, { exitCode: 0 });
		await r.power("start");
		r.says(probe("", { machine: "" }));
		await r.after(10 * MIN);
		expect(r.state()).toBe("failed");
		const { doneAt } = r.starts.row(UUID) ?? {};
		await r.after(10 * MIN);
		// the day it is followed for begins once
		expect(r.starts.row(UUID)?.doneAt).toBe(doneAt);
		r.says(probe(""));
		await r.after(MIN);
		expect(r.view()).toMatchObject({
			state: "confirmed",
			way: "agent",
			reason: null,
			commands: [],
		});
		expect(powers).toEqual(["start", "reboot"]);
	});

	test("that failed is not asked about for longer than a day", async () => {
		const r = await rig("identity");
		r.says(probe(""));
		r.vm.onExec(/ssh-keygen -A/, { exitCode: 0 });
		await r.power("start");
		r.says(probe("", { machine: "" }));
		await r.after(10 * MIN);
		await r.unseen(24 * 60 * MIN);
		r.says(probe(""));
		await r.after(MIN);
		expect(r.state()).toBe("failed");
	});

	test("whose agent comes late is not changed or restarted in the middle of its use: the owner gets the commands", async () => {
		const r = await rig("identity");
		const powers = r.powers();
		await r.power("start");
		await r.after(15 * MIN);
		expect(r.state()).toBe("given");
		r.says(probe(""));
		r.vm.onExec(/ssh-keygen -A/, { exitCode: 0 });
		await r.after(60 * MIN);
		expect(r.vm.execLog(NAME).filter((e) => e.args[1] !== PROBE)).toEqual([]);
		expect(powers).toEqual(["start"]);
		expect(r.view()).toMatchObject({
			state: "by-hand",
			reason: expect.stringMatching(/in use/),
		});
		expect(r.view()?.commands).toHaveLength(4);
	});

	test("that is still waiting is not ended by the owner: its CD would do it all the same at the next start", async () => {
		const r = await rig("identity");
		await expect(r.starts.done(r.machine())).rejects.toThrow(
			/own name .*15 minutes/,
		);
		expect(r.view()).toMatchObject({ state: "waiting", way: "cloud-init" });
		await r.power("start");
		await r.after(15 * MIN);
		expect(r.state()).toBe("given");
	});

	test("whose cloud-init never comes to an end does not wait for ever", async () => {
		const r = await rig("identity");
		r.says(probe("running"));
		await r.power("start");
		await r.after(14 * MIN);
		expect(r.state()).toBe("waiting");
		await r.after(MIN);
		expect(r.state()).toBe("given");
		r.says(probe("done"));
		await r.after(MIN);
		expect(r.state()).toBe("confirmed");
	});

	test("the restart is written down before it is asked for", async () => {
		const r = await rig("identity");
		let written: number | null | undefined;
		const power = r.vm.power;
		r.vm.power = async (name, action) => {
			if (action === "reboot") {
				written = r.starts.row(UUID)?.restartedAt;
				throw new NeoError("UNAVAILABLE", "the box is away");
			}
			await power(name, action);
		};
		r.says(probe(""));
		r.vm.onExec(/ssh-keygen -A/, { exitCode: 0 });
		await r.power("start");
		expect(written).toBe(r.clock.now);
		const powers = r.powers();
		r.says(probe("", { machine: "" }));
		await r.after(60 * MIN);
		expect(powers).toEqual([]);
		expect(r.state()).toBe("failed");
	});

	test("that has no systemd is left as it is, with the commands: nothing would make it a new machine ID", async () => {
		const r = await rig("identity");
		const powers = r.powers();
		r.says(probe("", { systemd: false }));
		await r.power("start");
		await r.after(60 * MIN);
		expect(r.vm.execLog(NAME).filter((e) => e.args[1] !== PROBE)).toEqual([]);
		expect(powers).toEqual(["start"]);
		expect(r.view()).toMatchObject({
			state: "by-hand",
			reason: expect.stringMatching(/no systemd/),
		});
		expect(r.view()?.commands).toHaveLength(4);
	});

	test("the script itself does nothing without systemd either", async () => {
		const r = await rig("identity");
		const powers = r.powers();
		r.says(probe(""));
		r.vm.onExec(/ssh-keygen -A/, { exitCode: 3 });
		await r.power("start");
		await r.after(10 * MIN);
		expect(powers).toEqual(["start"]);
		expect(r.state()).toBe("by-hand");
	});

	test("with cloud-init and no systemd is done, and says that the machine ID stays", async () => {
		const r = await rig("identity");
		r.says(probe("done", { systemd: false }));
		await r.power("start");
		expect(r.view()).toMatchObject({
			state: "confirmed",
			way: "cloud-init",
			reason: expect.stringMatching(/keeps the machine ID/),
		});
	});

	test("whose cloud-init did not restart it is not restarted by neod, and does not wait for ever", async () => {
		const r = await rig("identity");
		const powers = r.powers();
		r.says(probe("done", { machine: "" }));
		await r.power("start");
		await r.after(16 * MIN);
		expect(powers).toEqual(["start"]);
		expect(r.state()).toBe("failed");
	});

	test("a script that fails says why, with the commands to run", async () => {
		const r = await rig("identity");
		r.says(probe(""));
		r.vm.onExec(/ssh-keygen -A/, {
			exitCode: 1,
			stderr: "read-only file system\n",
		});
		await r.power("start");
		expect(r.view()).toMatchObject({
			state: "failed",
			reason: expect.stringContaining("read-only file system"),
			commands: [
				`echo ${NAME} | sudo tee /etc/hostname && sudo hostname ${NAME}`,
				expect.any(String),
				expect.any(String),
				"sudo reboot",
			],
		});
	});

	test("with no agent the owner is told what to run, and says when it is done", async () => {
		const r = await rig("identity");
		r.starts.expect({
			machineUuid: UUID,
			box: "local",
			kind: "identity",
			way: "agent",
			source: "web",
		});
		await r.power("start");
		await r.after(14 * MIN);
		expect(r.state()).toBe("waiting");
		await r.after(MIN);
		expect(r.view()).toMatchObject({
			state: "by-hand",
			way: "by-hand",
			source: "web",
		});
		expect(r.view()?.commands).toHaveLength(4);
		await r.starts.done(r.machine());
		expect(r.view()).toMatchObject({ state: "confirmed", commands: [] });
		await expect(r.starts.done(r.machine())).rejects.toThrow(/nothing left/);
	});

	test("an agent that may not run commands is not asked to for ever", async () => {
		const r = await rig("identity");
		r.starts.expect({
			machineUuid: UUID,
			box: "local",
			kind: "identity",
			way: "agent",
		});
		r.vm.guestExec = async () => {
			throw new NeoError(
				"UNAVAILABLE",
				"The guest agent of vm-new refused the command",
			);
		};
		await r.power("start");
		await r.after(15 * MIN);
		expect(r.view()).toMatchObject({
			state: "by-hand",
			reason: "Its guest agent does not let neod run a command",
		});
	});
});

describe("what is left over", () => {
	test("a deleted machine takes its CDs along", async () => {
		const r = await rig();
		const machine = r.machines.list().find((m) => m.name === NAME);
		await r.vm.deleteMachine(NAME, { deleteDisks: true });
		if (machine) await r.starts.gone(machine);
		expect(await r.files()).toEqual([]);
		expect(r.starts.row(UUID)).toBeUndefined();
	});

	test("the sweep deletes the CDs of machines that are on no list, after an hour, and no other", async () => {
		const r = await rig();
		const other = seedName("6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a78", true);
		await putSeed(r.vm, other, Buffer.alloc(2048));
		const made = (await r.vm.volumes("neo-iso")).find((v) => v.name === other);
		r.clock.now = (made?.mtime ?? 0) + 30 * MIN;
		await r.starts.sweep();
		expect(await r.files()).toContain(other);
		r.clock.now = (made?.mtime ?? 0) + 61 * MIN;
		await r.starts.sweep();
		expect(await r.files()).toEqual([FIRST, QUIET]);
		expect(r.starts.row(UUID)).toBeDefined();
	});

	test("a CD the owner took out stays; what is known of a machine that is gone does not, when its box answers", async () => {
		const r = await rig("identity");
		await r.vm.setCdrom(NAME, "sdb", null);
		r.clock.now += 24 * 60 * MIN;
		await r.machines.refresh();
		await r.starts.sweep();
		expect(await r.files()).toEqual([QUIET]);
		const volumes = r.vm.volumes;
		r.vm.volumes = async () => {
			throw new NeoError("UNAVAILABLE", "the box is away");
		};
		await r.vm.deleteMachine(NAME, { deleteDisks: true });
		await r.machines.refresh();
		await r.starts.sweep();
		expect(r.starts.row(UUID)).toBeDefined();
		r.vm.volumes = volumes;
		await r.starts.sweep();
		expect(r.starts.row(UUID)).toBeUndefined();
		expect(await r.files()).toEqual([]);
	});

	test("a CD that was cut off while it was written does not stay, and is written again before it is put in", async () => {
		const r = await rig("identity");
		r.starts.expect({
			machineUuid: UUID,
			box: "box-0000000a",
			kind: "identity",
			way: "cloud-init",
			state: "confirmed",
		});
		await r.vm.setCdrom(NAME, "sdb", null);
		await r.vm.deleteVolume("neo-iso", QUIET);
		const write = r.vm.writeVolume;
		r.vm.writeVolume = async () => {
			throw new NeoError("UNAVAILABLE", "the connection broke");
		};
		await expect(r.starts.arrived(UUID, NAME, "local")).rejects.toThrow(
			/connection broke/,
		);
		expect(await r.files()).toEqual([]);
		// a delete that did not get through either: the name is there, the content is not
		await r.vm.createVolume("neo-iso", QUIET, 56 * 1024, "raw");
		r.vm.writeVolume = write;
		await r.after(MIN);
		expect(await r.drives()).toEqual([null, QUIET]);
		const { stream } = await r.vm.readVolume("neo-iso", QUIET);
		const image = Buffer.concat(await stream.toArray());
		expect(readIso(image).files["meta-data"]).toContain(`neod-${UUID}`);
	});

	test("the first CD of a machine that nothing is known about (an older database) is taken out and removed too", async () => {
		const r = await rig();
		r.starts.unexpect(UUID);
		await r.unseen(2 * 60 * MIN);
		await r.starts.sweep();
		expect(r.view()).toMatchObject({ kind: "first", state: "waiting" });
		await r.starts.done(r.machine());
		expect(await r.files()).toEqual([QUIET]);
	});

	test("a machine that arrives on a box gets its quiet CD there, with the instance id it had", async () => {
		const r = await rig("identity");
		r.starts.expect({
			machineUuid: UUID,
			box: "box-0000000a",
			kind: "identity",
			way: "cloud-init",
			state: "confirmed",
		});
		await r.vm.setCdrom(NAME, "sdb", null);
		await r.vm.deleteVolume("neo-iso", QUIET);
		await r.starts.arrived(UUID, NAME, "local");
		expect(await r.drives()).toEqual([null, QUIET]);
		const { stream } = await r.vm.readVolume("neo-iso", QUIET);
		const image = Buffer.concat(await stream.toArray());
		expect(readIso(image).files["meta-data"]).toContain(`neod-${UUID}`);
	});
});

test("the scripts run in the machine are these, and take no value into their text", () => {
	expect(PROBE).toMatchInlineSnapshot(`
		"command -v cloud-init >/dev/null 2>&1 && cloud-init status --long 2>/dev/null
		echo "neod-instance: $(cat /var/lib/cloud/data/instance-id 2>/dev/null)"
		echo "neod-machine: $(cat /etc/machine-id 2>/dev/null)"
		[ -d /run/systemd/system ] && echo "neod-init: systemd"
		exit 0"
	`);
	expect(OWN_IDENTITY).toMatchInlineSnapshot(`
		"[ -d /run/systemd/system ] && [ -f /etc/machine-id ] || exit 3
		set -e
		name=$1
		printf '%s\\n' "$name" > /etc/hostname
		hostname "$name"
		if grep -q '^127\\.0\\.1\\.1[[:space:]]' /etc/hosts; then
			sed -i "s/^127\\.0\\.1\\.1[[:space:]].*/127.0.1.1 $name/" /etc/hosts
		fi
		if command -v ssh-keygen >/dev/null 2>&1; then
			rm -f /etc/ssh/ssh_host_*
			ssh-keygen -A >/dev/null
		fi
		if [ -d /run/systemd/system ] && [ -f /etc/machine-id ]; then rm -f /var/lib/dbus/machine-id; truncate -s 0 /etc/machine-id; fi
		sync"
	`);
});
