import type { HelperClient } from "@neo/host";
import {
	type BoxView,
	type JobKind,
	type JobView,
	NeoError,
	type OpsFacts,
	type PowerStartInput,
	type PowerStatus,
} from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { RestartGate } from "../host-settings/gate.js";
import { BoxExpectations } from "./expect.js";
import { type PowerDeps, PowerService, type PowerWho } from "./power.js";

const BOOT = "11111111-1111-4111-8111-111111111111";
const NEXT = "22222222-2222-4222-8222-222222222222";

const factsOf = (over: Partial<OpsFacts> = {}): OpsFacts => ({
	at: 1,
	bootId: BOOT,
	startedAt: 1,
	virtual: false,
	units: [],
	runs: [],
	terminals: 2,
	rootEncrypted: false,
	...over,
});

const boxOf = (id: string, over: Partial<BoxView> = {}): BoxView => ({
	id,
	name: id === "local" ? "neo-host" : "box-2",
	color: "blue",
	address: "192.168.1.20",
	link: "online",
	since: 1,
	reason: null,
	release: null,
	memoryBytes: null,
	memoryFreeBytes: null,
	diskBytes: null,
	diskFreeBytes: null,
	threads: null,
	terminalEnabled: false,
	canWake: false,
	...over,
});

const job = (kind: JobKind, target: string | null = null): JobView => ({
	id: `job-${kind}`,
	kind,
	state: "running",
	progress: 40,
	message: "",
	steps: [],
	target,
	createdAt: 1,
	updatedAt: 1,
	result: null,
});

const OTHER = "box-0f0f0f0f";

let db: Db;
beforeEach(() => {
	db = openDb(":memory:");
	runMigrations(db);
});
afterEach(() => {
	vi.restoreAllMocks();
});

function rig(over: Partial<PowerDeps> = {}) {
	const calls: string[] = [];
	const looks = new Set<() => void>();
	const audits: string[] = [];
	const state = {
		boxes: [boxOf("local"), boxOf(OTHER)],
		jobs: { local: [] as JobView[], [OTHER]: [] as JobView[] },
		facts: {
			local: factsOf() as OpsFacts | null,
			[OTHER]: factsOf() as OpsFacts | null,
		} as Record<string, OpsFacts | null>,
		on: ["maple", "birch"],
		/** Machines that do not react to being asked. */
		deaf: new Set<string>(),
		work: [] as string[],
		/** A machine something is done on. */
		machineWork: null as string | null,
		/** When a machine is asked to shut down. */
		asked: () => {},
		atWork: [] as { op: "drive.format"; since: number; stuck: boolean }[],
		unlockProblem: null as string | null,
		lock: null as Awaited<ReturnType<PowerDeps["lock"]>>,
		/** What the helper does with the order. */
		order: async (_box: string): Promise<void> => {},
		/** Whether a job ends when it is cancelled. */
		ends: true,
		guards: new Set<unknown>(),
		/** A machine is off at last. */
		goes(name: string) {
			state.on = state.on.filter((n) => n !== name);
			for (const look of looks) look();
		},
	};
	const gate = new RestartGate();
	const clock = () => Date.now();
	const known = new Map<string, OpsFacts>();
	const expected = new BoxExpectations(db, clock);
	const deps: PowerDeps = {
		db,
		clock,
		boxes: () => state.boxes,
		facts: {
			read: async (box) => {
				const facts = state.facts[box];
				if (!facts) throw new NeoError("UNAVAILABLE", "box is offline");
				known.set(box, facts);
				return facts;
			},
			known: (box) => known.get(box) ?? null,
		},
		helper: (box) =>
			({
				call: async (op: string) => {
					if (op === "helper.ping") return { atWork: state.atWork };
					calls.push(`${box}:${op}`);
					await state.order(box);
					return { ok: true };
				},
			}) as unknown as HelperClient,
		jobs: {
			list: () => state.jobs.local,
			activeOn: () => state.jobs[OTHER] ?? [],
			remoteRows: () => [],
			cancel: async (id: string) => {
				calls.push(`cancel ${id}`);
				if (state.ends) state.jobs.local = [];
			},
			ended: () =>
				state.ends ? Promise.resolve() : new Promise<void>(() => {}),
			addStartGuard: (guard: unknown) => {
				state.guards.add(guard);
				return () => void state.guards.delete(guard);
			},
		} as unknown as PowerDeps["jobs"],
		gate,
		machines: () => ({
			running: () => [...state.on],
			power: async (name, action) => {
				calls.push(`${action} ${name}`);
				if (action === "shutdown") state.asked();
				if (action === "start") state.on.push(name);
				else if (action === "forceOff" || !state.deaf.has(name))
					state.on = state.on.filter((n) => n !== name);
			},
			waitStopped: async (name, _ms, signal) => {
				if (state.on.includes(name) && !signal.aborted)
					await new Promise<void>((done) => {
						signal.addEventListener("abort", () => done(), { once: true });
						looks.add(() => !state.on.includes(name) && done());
					});
				return !state.on.includes(name);
			},
		}),
		containers: async () => 7,
		work: () => state.work,
		machineWork: () => state.machineWork,
		lock: async () => state.lock,
		unlockProblem: async () => state.unlockProblem,
		notes: async () => [],
		expect: expected,
		onError: () => {},
		timing: {
			jobsMs: 30,
			workMs: 60,
			goneMs: 30,
			backMs: 80,
			unknownMs: 40,
			pollMs: 5,
		},
		...over,
	};
	const who: PowerWho = {
		network: "lan",
		address: "192.168.1.30",
		sees: () => true,
		audit: (action) => void audits.push(action),
	};
	const power = new PowerService(deps);
	const run = () =>
		power.status(() => true).run as NonNullable<PowerStatus["run"]>;
	const over_ = () =>
		vi.waitFor(() => {
			if (run().state === "running") throw new Error("still running");
			return run();
		});
	const start = (input: Partial<PowerStartInput> = {}, as = who) =>
		power.start(
			{
				box: "local",
				action: "reboot",
				confirmName: "neo-host",
				acks: [],
				...input,
			},
			as,
		);
	return {
		state,
		calls,
		audits,
		power,
		who,
		gate,
		expected,
		deps,
		run,
		over: over_,
		start,
	};
}
const TWO = { box: OTHER, confirmName: "box-2" };

describe("this server", () => {
	test("backups end first, then the machines, then the host is told", async () => {
		const r = rig({ timing: { goneMs: 60_000 } });
		r.state.jobs.local = [job("vm.backup", "maple")];
		await r.start();
		expect(r.gate.holding()).toBe(true);
		await vi.waitFor(() => expect(r.calls).toContain("local:system.reboot"));
		expect(r.calls).toEqual([
			"cancel job-vm.backup",
			"shutdown maple",
			"shutdown birch",
			"local:system.reboot",
		]);
		expect(r.run()).toMatchObject({ phase: "host", canCancel: false });
		expect(r.audits).toEqual([
			"ops.power.reboot.requested",
			"ops.power.reboot.sent",
		]);
	});

	test("told but still on: exactly the machines it stopped start again", async () => {
		const r = rig();
		await r.start({ action: "poweroff" });
		const end = await r.over();
		expect(end.state).toBe("failed");
		expect(end.text).toMatch(/still on\. 2 machines started again\.$/);
		expect(r.state.on.sort()).toEqual(["birch", "maple"]);
		expect(r.gate.holding()).toBe(false);
	});

	test("the helper refuses: its reason is shown and the machines are back", async () => {
		const r = rig();
		r.state.order = async () => {
			throw new NeoError("CONFLICT", "Debian is installing its daily updates");
		};
		await r.start();
		const end = await r.over();
		expect(end.text).toBe(
			"Debian is installing its daily updates. 2 machines started again.",
		);
		expect(end.stopped.count).toBe(0);
	});

	test("a backup that does not end stops the run before any machine is touched", async () => {
		const r = rig();
		r.state.ends = false;
		r.state.jobs.local = [job("vm.backup")];
		await r.start();
		const end = await r.over();
		expect(end).toMatchObject({ state: "failed", phase: "jobs" });
		expect(end.text).toMatch(/did not end in time \(Backup of a machine\)/);
		expect(r.calls).toEqual(["cancel job-vm.backup"]);
	});

	test("what was ended before that is said, not only that no machine was stopped", async () => {
		const r = rig({ timing: { jobsMs: 60 } });
		const slow = job("vm.backup");
		r.state.jobs.local = [slow, job("volume.backup")];
		r.deps.jobs.ended = (id: string) =>
			id === slow.id ? new Promise<void>(() => {}) : Promise.resolve();
		r.state.ends = false;
		await r.start();
		const end = await r.over();
		expect(end.text).toMatch(
			/^A job did not end in time \(Backup of a machine\)\. Already ended, and not finished: [^.]+\. No machine was stopped\.$/,
		);
		expect(end.text).not.toMatch(/Nothing was stopped/);
	});

	test("cancelled while a backup ends: nothing was stopped", async () => {
		const r = rig({ timing: { jobsMs: 60_000 } });
		r.state.ends = false;
		r.state.jobs.local = [job("vm.backup")];
		const { id } = await r.start();
		r.power.cancel(id);
		expect(await r.over()).toMatchObject({
			state: "cancelled",
			stopped: { count: 0 },
			canStartAgain: false,
		});
	});

	test("cancelled while the machines shut down: they can be started again, and only they", async () => {
		const r = rig();
		r.state.deaf.add("birch");
		const { id } = await r.start();
		await vi.waitFor(() => expect(r.run().phase).toBe("machines"));
		await vi.waitFor(() => expect(r.state.on).toEqual(["birch"]));
		r.power.cancel(id);
		expect(await r.over()).toMatchObject({
			state: "cancelled",
			canStartAgain: true,
		});
		expect(r.calls).not.toContain("local:system.reboot");
		expect(r.calls).not.toContain("forceOff birch");
		// what is still going down is waited for, and then started too
		expect(r.power.startMachines(id, r.who).canStartAgain).toBe(false);
		await vi.waitFor(() => expect(r.calls).toContain("start maple"));
		expect(() => r.power.startMachines(id, r.who)).toThrow(/nothing to start/);
		r.state.goes("birch");
		await vi.waitFor(() => expect(r.run().stopped.count).toBe(0));
		expect(r.state.on).toContain("maple");
	});

	test("a machine that does not react: its power can be taken away", async () => {
		const r = rig();
		r.state.deaf.add("birch");
		const { id } = await r.start();
		await vi.waitFor(() => expect(r.run().canForce).toBe(true));
		await vi.waitFor(() => expect(r.state.on).toEqual(["birch"]));
		r.power.forceMachines(id, r.who);
		await vi.waitFor(() => expect(r.calls).toContain("local:system.reboot"));
		expect(r.calls).toContain("forceOff birch");
		expect(r.audits).toContain("ops.power.reboot.force");
	});

	test("too late to cancel once the host was told, and only one run at a time", async () => {
		const r = rig({ timing: { goneMs: 60_000 } });
		const { id } = await r.start();
		await vi.waitFor(() => expect(r.run().phase).toBe("host"));
		expect(() => r.power.cancel(id)).toThrow(/too late/);
		await expect(r.start()).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(r.start({ ...TWO })).rejects.toMatchObject({
			code: "CONFLICT",
		});
	});

	test("no answer to the order is no refusal: no machine starts on a server that may be going down", async () => {
		for (const text of [
			"neo-helper did not answer in time",
			"systemd did not answer in time",
			"neo-helper is not running (sudo systemctl status neo-helper.socket)",
		]) {
			const r = rig({ timing: { goneMs: 60_000, unknownMs: 60_000 } });
			r.state.order = async () => {
				throw new NeoError("UNAVAILABLE", text);
			};
			await r.start();
			await vi.waitFor(() =>
				expect(r.run().text).toMatch(/no answer came\. Waiting/),
			);
			await new Promise((done) => setTimeout(done, 20));
			expect(r.run().state).toBe("running");
			expect(r.state.on).toEqual([]);
			expect(r.gate.holding()).toBe(true);
		}
		// it is still on after all that time: it was not taken
		const r = rig();
		r.state.order = async () => {
			throw new NeoError("UNAVAILABLE", "systemd did not answer in time");
		};
		await r.start();
		expect((await r.over()).text).toMatch(/still on\. 2 machines started/);
		// a clear no is one at once
		const no = rig({ timing: { goneMs: 60_000, unknownMs: 60_000 } });
		no.state.order = async () => {
			throw new NeoError("UNAVAILABLE", "systemd did not accept the reboot");
		};
		await no.start();
		expect((await no.over()).text).toMatch(/did not accept the reboot/);
	});

	test.each(["reboot", "poweroff"] as const)(
		"%s: an unlock environment that is out of order only since the start ends the run",
		async (action) => {
			const r = rig();
			r.state.deaf.add("birch");
			const { id } = await r.start({ action });
			await vi.waitFor(() => expect(r.run().canForce).toBe(true));
			r.state.unlockProblem = "The unlock image is older than the kernel";
			r.power.forceMachines(id, r.who);
			const end = await r.over();
			expect(end.text).toMatch(/^The unlock image is older than the kernel/);
			expect(r.calls).not.toContain(`local:system.${action}`);
			expect(r.state.on.sort()).toEqual(["birch", "maple"]);
		},
	);

	test("one that was known, with a keyboard at hand, does not stop the switch-off", async () => {
		const r = rig();
		r.state.unlockProblem = "The unlock image is older than the kernel";
		await r.start({ action: "poweroff", acks: ["keyboard"] });
		await vi.waitFor(() => expect(r.calls).toContain("local:system.poweroff"));
	});

	test("a short piece of work on a machine that has just gone off is waited for", async () => {
		const r = rig({ timing: { workMs: 5000, goneMs: 60_000, pollMs: 5 } });
		// the CD of a first start is taken out as soon as the machine is off
		r.state.asked = () => {
			r.state.machineWork = "A machine is being worked on (maple)";
		};
		await r.start();
		await vi.waitFor(() => expect(r.state.on).toEqual([]));
		await new Promise((done) => setTimeout(done, 40));
		expect(r.calls).not.toContain("local:system.reboot");
		expect(r.run()).toMatchObject({ state: "running", canCancel: true });
		r.state.machineWork = null;
		await vi.waitFor(() => expect(r.calls).toContain("local:system.reboot"));
		expect(r.calls.filter((call) => call.startsWith("start"))).toEqual([]);
	});

	test("work on a machine that goes on ends the run after a while, and the machines are back", async () => {
		const r = rig();
		r.state.asked = () => {
			r.state.machineWork = "A machine is being worked on (maple)";
		};
		await r.start();
		const end = await r.over();
		expect(end.state).toBe("failed");
		expect(end.text).toMatch(
			/^A machine is being worked on.*2 machines started again\.$/,
		);
		expect(r.calls).not.toContain("local:system.reboot");
	});

	test("a machine that is worked on forbids the restart at first", async () => {
		const r = rig();
		r.state.machineWork = "A machine is being worked on (maple)";
		const impact = await r.power.impact("local", "reboot", r.who);
		expect(impact.blockers.map((b) => b.text)).toEqual([
			"A machine is being worked on (maple).",
		]);
	});

	test("what began while the machines went down ends the run", async () => {
		const r = rig();
		r.state.deaf.add("birch");
		const { id } = await r.start();
		await vi.waitFor(() => expect(r.run().canForce).toBe(true));
		r.state.jobs.local = [job("vm.restore")];
		r.power.forceMachines(id, r.who);
		const end = await r.over();
		expect(end.text).toMatch(/^Meanwhile a job began \(Restoring a machine\)/);
		expect(r.calls).not.toContain("local:system.reboot");
		expect(r.state.on.sort()).toEqual(["birch", "maple"]);
	});
});

describe("what is refused before the password is asked for", () => {
	test.each(["vm.restore", "takeout.duplicates", "stack.data-move"] as const)(
		"%s",
		async (kind) => {
			const r = rig();
			r.state.jobs.local = [job(kind)];
			await expect(r.start()).rejects.toMatchObject({ code: "CONFLICT" });
			expect(r.calls).toEqual([]);
			expect(r.audits).toEqual([]);
		},
	);

	test("the wrong name, a missing tick, a run of root, other work", async () => {
		const r = rig();
		await expect(r.start({ confirmName: "box-2" })).rejects.toMatchObject({
			code: "INVALID",
		});
		const afar = { ...r.who, network: "tailscale" as const };
		await expect(r.start({ action: "poweroff" }, afar)).rejects.toMatchObject({
			code: "INVALID",
			message: expect.stringMatching(/^Tick this first/),
		});
		r.state.facts.local = factsOf({
			runs: [
				{
					unit: "apt-daily.service",
					scope: "host",
					text: "Debian is installing its daily updates",
				},
			],
		});
		await expect(r.start()).rejects.toThrow(/daily updates/);
		r.state.facts.local = factsOf();
		r.state.work = ["A machine is being moved"];
		await expect(r.start()).rejects.toThrow("A machine is being moved.");
		expect(r.calls).toEqual([]);
	});

	test.each(["reboot", "poweroff"] as const)(
		"%s of an encrypted server from the Internet; from Tailscale the password has to be at hand",
		async (action) => {
			const r = rig();
			r.state.lock = {
				node: "neo-unlock",
				sshPort: null,
				page: null,
				recoveryUnseen: false,
			};
			const from = (network: PowerWho["network"]) => ({ ...r.who, network });
			await expect(r.start({ action }, from("internet"))).rejects.toThrow(
				/cannot be typed from the Internet/,
			);
			const impact = await r.power.impact("local", action, from("tailscale"));
			expect(impact.needs.map((n) => n.ack)).toContain("password");
			expect(impact.blockers).toEqual([]);
			// the page that covers itself while the server is away says where the password is typed
			expect(impact.unlock).toEqual({ page: null, node: "neo-unlock" });
			expect((await r.power.impact(OTHER, action, r.who)).unlock).toBeNull();
		},
	);

	test("an unlock environment that is not in order forbids the restart; the switch-off asks for a keyboard", async () => {
		const r = rig();
		r.state.unlockProblem = "The unlock image is older than the kernel";
		await expect(r.start()).rejects.toThrow(/unlock image/);
		const off = await r.power.impact("local", "poweroff", r.who);
		expect(off.blockers).toEqual([]);
		expect(off.needs.map((n) => n.ack)).toEqual(["keyboard"]);
	});

	test("root work forbids; one that never ends is only a warning that names it", async () => {
		const r = rig();
		const since = Date.now() - 20 * 60_000;
		r.state.atWork = [{ op: "drive.format", since, stuck: false }];
		await expect(r.start()).rejects.toThrow(/\(drive\.format\)/);
		r.state.atWork = [{ op: "drive.format", since, stuck: true }];
		const impact = await r.power.impact("local", "reboot", r.who);
		expect(impact.blockers).toEqual([]);
		expect(impact.notes).toContainEqual({
			tone: "danger",
			text: expect.stringMatching(/for 20 minutes \(drive\.format\)/),
		});
	});

	test("what an app does is not named to a network that does not see it", async () => {
		const r = rig();
		r.state.jobs.local = [job("vm.backup", "maple")];
		const impact = await r.power.impact("local", "reboot", {
			...r.who,
			sees: () => false,
		});
		expect(impact.machines).toEqual({ count: 2, names: null });
		expect(JSON.stringify(impact)).not.toContain("maple");
	});
});

describe("a second box", () => {
	test("no machine is started there from when the machines are shut down, and this server's may", async () => {
		const r = rig();
		expect(r.power.goingDown(OTHER)).toBeNull();
		r.state.deaf.add("maple");
		await r.start(TWO);
		await vi.waitFor(() => expect(r.calls).toContain("shutdown maple"));
		expect(r.power.goingDown(OTHER)).toBe(
			"box-2 is about to be restarted or switched off",
		);
		expect(r.power.goingDown("local")).toBeNull();
	});

	test("a job there forbids it, the same job here does not", async () => {
		const r = rig();
		r.state.jobs.local = [job("vm.restore")];
		expect((await r.power.impact(OTHER, "reboot", r.who)).blockers).toEqual([]);
		// one that works on two computers is in both lists
		r.state.jobs[OTHER] = [job("vm.restore")];
		for (const box of ["local", OTHER])
			expect(
				(await r.power.impact(box, "reboot", r.who)).blockers,
			).toHaveLength(1);
	});

	test("restarted: done once it answers from another start", async () => {
		// long enough for a busy machine: nothing waits for its end
		const r = rig({ timing: { backMs: 5000, pollMs: 5 } });
		r.state.order = async () => {
			setTimeout(() => {
				r.state.facts[OTHER] = factsOf({ bootId: NEXT });
			}, 20);
		};
		await r.start(TWO);
		expect(r.state.guards.size).toBe(1);
		expect(r.gate.holding()).toBe(false);
		const end = await r.over();
		expect(end).toMatchObject({ state: "done", phase: "back" });
		expect(end.text).toMatch(/^box-2 is back after 0:0\d\.$/);
		expect(r.expected.get(OTHER)).toBeNull();
		await vi.waitFor(() => expect(r.state.guards.size).toBe(0));
	});

	test("one that never comes back is a failure, and stays expected", async () => {
		const r = rig();
		r.state.order = async (box) => {
			r.state.facts[box] = null;
			r.state.boxes[1] = boxOf(OTHER, { link: "offline" });
		};
		await r.start(TWO);
		expect(await r.over()).toMatchObject({
			state: "failed",
			text: expect.stringMatching(/^box-2 has not come back/),
			canStartAgain: true,
		});
		expect(r.power.covers(OTHER)).toBe(true);
	});

	test("switched off is done with the answer, and its silence is expected", async () => {
		const r = rig();
		await r.start({ ...TWO, action: "poweroff" });
		expect(await r.over()).toMatchObject({
			state: "done",
			text: "box-2 was switched off.",
		});
		expect(r.power.covers(OTHER)).toBe(true);
		expect(r.power.status(() => true).expected).toMatchObject([
			{ box: OTHER, action: "poweroff" },
		]);
	});

	test("the connection lost with the order: unknown when it stays silent", async () => {
		const r = rig();
		r.state.order = async () => {
			r.state.boxes[1] = boxOf(OTHER, { link: "offline" });
			throw new NeoError("UNAVAILABLE", "The box closed the connection");
		};
		await r.start(TWO);
		expect((await r.over()).state).toBe("unknown");
	});

	test("refused there: nothing is expected and its machines are on again", async () => {
		const r = rig();
		r.state.order = async () => {
			throw new NeoError("CONFLICT", "Packages are being installed");
		};
		await r.start(TWO);
		expect((await r.over()).state).toBe("failed");
		expect(r.expected.get(OTHER)).toBeNull();
		expect(r.state.on.sort()).toEqual(["birch", "maple"]);
	});

	test("one that does not answer cannot be told", async () => {
		const r = rig();
		r.state.boxes[1] = boxOf(OTHER, { link: "offline" });
		r.state.facts[OTHER] = null;
		await expect(r.start(TWO)).rejects.toThrow("box-2 does not answer.");
	});

	test("one on another release: whether its update runs or has failed", async () => {
		const r = rig();
		r.state.boxes[1] = boxOf(OTHER, { link: "mismatch" });
		await expect(r.start(TWO)).rejects.toThrow("box-2 is being updated.");
		r.state.boxes[1] = boxOf(OTHER, {
			link: "mismatch",
			update: { step: "failed", message: "The installer failed" },
		});
		await expect(r.start(TWO)).rejects.toThrow(
			"box-2 runs another release of neod and could not be updated. Open Settings > Boxes and choose Try again.",
		);
	});
});

describe("neod ended in the middle", () => {
	/** What the database holds when neod dies in `phase`. */
	async function dies(phase: "machines" | "host") {
		const r = rig({ timing: { goneMs: 60_000 } });
		if (phase === "machines") r.state.deaf.add("birch");
		await r.start();
		await vi.waitFor(() => expect(r.run().phase).toBe(phase));
		await vi.waitFor(() => expect(r.run().stopped.count).toBe(2));
		return r;
	}

	test("while machines shut down: says so and offers to start them", async () => {
		await dies("machines");
		const r = rig();
		r.state.on = ["birch"];
		await r.power.recover(r.who.audit);
		expect(r.run()).toMatchObject({ state: "failed", canStartAgain: true });
		expect(r.power.attention()).toMatchObject([
			{ id: "power-interrupted:local", level: "warn" },
		]);
		r.power.startMachines(r.run().id, r.who);
		await vi.waitFor(() => expect(r.calls).toEqual(["start maple"]));
		r.state.goes("birch");
		await vi.waitFor(() => expect(r.power.attention()).toEqual([]));
		expect(r.calls).toEqual(["start maple", "start birch"]);
	});

	test("after the restart: the host has another start, and it is done", async () => {
		await dies("host");
		const r = rig();
		r.state.facts.local = factsOf({ bootId: NEXT });
		await r.power.recover(r.who.audit);
		expect(r.run()).toMatchObject({
			state: "done",
			text: "This server was restarted.",
		});
		expect(r.audits).toEqual(["ops.power.reboot.done"]);
		expect(r.power.attention()).toEqual([]);
	});

	test("nothing was going on: nothing is said", async () => {
		const r = rig();
		await r.power.recover(r.who.audit);
		expect(r.power.status(() => true).run).toBeNull();
	});
});

describe("one order without the steps before it", () => {
	const order = vi.fn(async () => {});
	beforeEach(() => order.mockClear());

	test("goes out when nothing is in the way", async () => {
		const r = rig();
		await r.power.direct(OTHER, "reboot", r.who, order);
		expect(order).toHaveBeenCalledOnce();
		expect(r.power.covers(OTHER)).toBe(true);
	});

	test("not while a backup runs, not past a tick, not during a run", async () => {
		const r = rig();
		r.state.jobs.local = [job("vm.backup")];
		await expect(
			r.power.direct("local", "reboot", r.who, order),
		).rejects.toThrow(/Settings > Power & services/);
		r.state.jobs.local = [];
		await expect(
			r.power.direct(
				OTHER,
				"poweroff",
				{ ...r.who, network: "tailscale" },
				order,
			),
		).rejects.toThrow(/only possible in Settings > Power & services/);
		r.state.deaf.add("birch");
		await r.start();
		await expect(
			r.power.direct(OTHER, "reboot", r.who, order),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(order).not.toHaveBeenCalled();
	});

	test("refused: nothing is expected; an answer that got lost: it stays expected", async () => {
		const r = rig();
		await expect(
			r.power.direct(OTHER, "reboot", r.who, async () => {
				throw new NeoError("CONFLICT", "no");
			}),
		).rejects.toThrow("no");
		expect(r.power.covers(OTHER)).toBe(false);
		await expect(
			r.power.direct(OTHER, "reboot", r.who, async () => {
				throw new NeoError("UNAVAILABLE", "The box closed the connection");
			}),
		).rejects.toThrow();
		expect(r.power.covers(OTHER)).toBe(true);
	});
});
