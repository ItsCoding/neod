import { hostname } from "node:os";
import { type BoxConnection, createHost } from "@neo/host";
import {
	type BoxView,
	type EncryptionStatus,
	NeoError,
	type OpsFacts,
} from "@neo/shared";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { RestartGate } from "../host-settings/gate.js";
import type { JobService } from "../jobs/service.js";
import { BoxExpectations } from "./expect.js";
import { createHostOps, type HostOpsParts } from "./wire.js";

const TWO = "box-0f0f0f0f";
const NEXT = "22222222-2222-4222-8222-222222222222";
const who = {
	network: "tailscale" as const,
	address: "100.64.0.7",
	sees: () => true,
};

let db: Db;
beforeEach(() => {
	db = openDb(":memory:");
	runMigrations(db);
});
const ends: (() => void)[] = [];
afterEach(() => {
	for (const end of ends.splice(0)) end();
	db.$client.close();
});

function rig(over: Partial<HostOpsParts> = {}) {
	const host = createHost({ NEO_HOST: "mock" });
	const state = {
		link: "online" as BoxView["link"],
		bootId: "11111111-1111-4111-8111-111111111111",
		changed: () => {},
	};
	const two = async (): Promise<OpsFacts> => ({
		...((await host.opsFacts?.()) as OpsFacts),
		bootId: state.bootId,
	});
	const gate = new RestartGate();
	const expect_ = new BoxExpectations(db, Date.now);
	const ops = createHostOps({
		db,
		clock: Date.now,
		host,
		name: () => "neo-host",
		boxes: {
			list: () =>
				[
					{ id: "local", name: "neo-host", link: "online", canWake: false },
					{ id: TWO, name: "box-2", link: state.link, canWake: true },
				] as BoxView[],
			connection: () =>
				({
					state: { link: state.link },
					// As the real connection: the facts are a request, a call of them is an unknown operation.
					request: async (op: string) => {
						if (op === "ops.facts") return two();
						throw new NeoError("NOT_FOUND", "Unknown operation");
					},
					call: async (op: string) => {
						if (op === "ops.facts")
							throw new NeoError("NOT_FOUND", "Unknown operation");
						throw new NeoError("UNAVAILABLE", "box did not answer in time");
					},
				}) as unknown as BoxConnection,
			onChange: (callback) => {
				state.changed = callback;
				return () => {};
			},
		},
		updating: () => false,
		expect: expect_,
		jobs: {
			list: () => [],
			activeOn: () => [],
			remoteRows: () => [],
		} as unknown as JobService,
		gate,
		work: [],
		assistantAnswers: () => false,
		aptBusy: () => false,
		neoUpdating: () => false,
		hwcheck: () => false,
		docker: true,
		encryption: async () => null,
		stateLocked: () => false,
		page: () => "https://neo.example.com",
		unlockProblem: async () => null,
		rebootNotes: async () => [],
		kernelHold: () => null,
		dataDisks: () => 0,
		hidden: new Set(),
		wanted: () => true,
		restartTunnel: null,
		notify: { reconcile: async () => {} },
		owners: () => [],
		networkOf: () => "lan",
		onError: (_what, error) => {
			throw error;
		},
		...over,
	});
	ends.push(() => ops.stop());
	return { ops, state, gate, expected: expect_ };
}

test("a plain mock host: nothing in the way, its containers are counted", async () => {
	const { ops } = rig();
	const impact = await ops.power.impact("local", "reboot", who);
	expect(impact.blockers).toEqual([]);
	expect(impact.containers).toBeGreaterThan(0);
	expect(impact.terminals).toBe(2);
});

test("a kernel that would not start is the first thing said, in red and with its title", async () => {
	const { ops } = rig({
		kernelHold: () => ({
			why: "incomplete",
			running: "6.12.1",
			newest: "6.12.2",
		}),
	});
	for (const action of ["reboot", "poweroff"] as const) {
		const { notes } = await ops.power.impact("local", action, who);
		expect(notes[0]).toMatchObject({
			tone: "danger",
			title: "Do not reboot: kernel 6.12.2 has no initramfs",
		});
		expect(notes[0]?.text).toContain("would not start with kernel 6.12.2");
	}
	// one that may still be started stays among the others
	const other = rig({
		kernelHold: () => ({
			why: "not-used",
			running: "6.12.1",
			newest: "6.12.2",
		}),
	});
	const { notes } = await other.ops.power.impact("local", "reboot", who);
	expect(notes[0]?.title).toBeUndefined();
	expect(notes.find((n) => n.text.includes("6.12.2"))?.tone).toBe("warn");
});

test("work on a machine holds back the restart of the computer the machine is on", async () => {
	let busy: Record<string, string> = { [TWO]: "maple" };
	const { ops } = rig({
		machines: {
			list: () => [],
			power: async () => {},
			// this server's restart ends neod, and with it what neod does anywhere
			busyWith: (box) =>
				box === "local"
					? (Object.values(busy)[0] ?? null)
					: (busy[box] ?? null),
			originals: { list: () => [] },
		},
	});
	const texts = async (box: string, sees = who.sees) =>
		(await ops.power.impact(box, "reboot", { ...who, sees })).blockers.map(
			(b) => b.text,
		);
	expect(await texts(TWO)).toEqual([
		"A machine is being worked on (maple). Wait until that is done.",
	]);
	expect(await texts(TWO, () => false)).toEqual([
		"A machine is being worked on. Wait until that is done.",
	]);
	expect(await texts("local")).toHaveLength(1);
	busy = { local: "birch" };
	expect(await texts(TWO)).toEqual([]);
});

test("what is under way on each computer is in the way of that one", async () => {
	const { ops, gate } = rig({
		work: [() => "A stack or an image is being worked on"],
		aptBusy: () => true,
		neoUpdating: () => true,
		hwcheck: (box) => box === TWO,
		updating: (box) => box === TWO,
		machines: {
			list: () => [],
			power: async () => {},
			busyWith: () => null,
			originals: {
				list: () => [
					{ fromBox: "local", toBox: TWO, state: "moving" },
					{ fromBox: "local", toBox: "box-00000000", state: "kept" },
				],
			},
		},
	});
	const over = gate.track("A file is being uploaded");
	const texts = async (box: string) =>
		(await ops.power.impact(box, "reboot", who)).blockers.map((b) => b.text);
	const own = await texts("local");
	for (const part of [
		/A machine is being moved/,
		/A file is being uploaded/,
		/A stack or an image/,
		/Packages of this server/,
		/neod is being updated/,
	])
		expect(own.some((text) => part.test(text))).toBe(true);
	expect(own.some((text) => /hardware check/.test(text))).toBe(false);
	over();
	expect(await texts(TWO)).toEqual([
		"A machine is being moved. Wait until that is done.",
		"A hardware check is running on box-2. Wait until it is over, or cancel it.",
		"box-2 is being updated. Wait until that is done.",
	]);
});

test("the password of the disk: where it can be typed, by what is set up", async () => {
	const status = {
		configured: true,
		tailscale: "host",
		sshLogins: 0,
		sshPort: 2222,
		recoveryKeyUnseen: false,
	} as EncryptionStatus;
	const acks = async (over: Partial<HostOpsParts>) => {
		const impact = await rig(over).ops.power.impact("local", "reboot", who);
		return {
			acks: impact.needs.map((need) => need.ack),
			text: impact.notes.map((note) => note.text).join(" "),
		};
	};
	const node = await acks({ encryption: async () => status });
	expect(node.acks).toEqual(["password"]);
	expect(node.text).toContain(`${hostname()}-unlock`);
	const none = await acks({
		encryption: async () => ({ ...status, tailscale: "off" }),
	});
	expect(none.acks).toEqual(["unlock-at-host"]);
	// encrypted, and the root helper does not say more: nothing is promised
	const silent = await acks({
		encryption: async () => {
			throw new NeoError("UNAVAILABLE", "no answer");
		},
	});
	expect(silent.acks).toEqual(["unlock-at-host"]);
	expect((await acks({ stateLocked: () => true })).acks).toEqual(["password"]);
	expect((await acks({})).acks).toEqual([]);
});

test("a box that was expected to be away is no longer, once it answers from a new start or is removed", async () => {
	const { ops, state, expected } = rig();
	await ops.start();
	const wait = () =>
		expected.set(TWO, {
			action: "poweroff",
			bootId: state.bootId,
			asksPassword: false,
		});
	wait();
	state.changed();
	await new Promise((done) => setTimeout(done, 20));
	// it has not gone yet
	expect(expected.get(TWO)).not.toBeNull();
	state.link = "offline";
	state.changed();
	state.link = "online";
	state.bootId = NEXT;
	state.changed();
	await vi.waitFor(() => expect(expected.get(TWO)).toBeNull());
	expected.set("box-00000000", {
		action: "reboot",
		bootId: null,
		asksPassword: null,
	});
	state.changed();
	await vi.waitFor(() => expect(expected.list()).toEqual([]));
});

test("neod restarts through its gate, and only when nothing would be cut", async () => {
	const { ops, gate } = rig();
	await ops.services.list("local");
	const over = gate.track("A file is being uploaded");
	await expect(ops.services.restart("local", "neo")).rejects.toThrow(
		"A file is being uploaded",
	);
	expect(gate.holding()).toBe(false);
	over();
	await expect(ops.services.restart("local", "neo")).resolves.toMatchObject({
		state: "requested",
	});
	expect(gate.holding()).toBe(true);
});
