import { afterEach, describe, expect, test } from "vitest";
import { finished } from "../backups/test-rig.js";
import { TerminalTargets } from "../terminal/targets.js";
import { hostKeyAliasOf } from "../vault/enrol.js";
import { type MoveRig, MV, moveRig } from "./move-rig.js";

// Terminal access moves with the machine (owner priority 2026-12-22): the enrolment is the machine's by UUID, the host key alias is made
// of the UUID, and the address is the one the box of the machine reports. A move changes none of the first two.

let m: MoveRig;
afterEach(() => m.dispose());

/** The machines as the terminal sees them: a running machine has an address on the LAN, whichever box runs it (the box tells it). */
const seen = () =>
	m.rig.machines
		.list()
		.map((x) => ({ ...x, ip: x.state === "running" ? "192.168.1.50" : null }));
const addressed = () => m.rig.machines.refresh();
const settle = async () => {
	await m.rig.machines.refresh();
};

function enrolled() {
	const targets = new TerminalTargets({
		db: m.rig.db,
		machines: seen,
	});
	targets.save(
		{ id: m.uuid, name: MV },
		{ user: "user", hostKeyAlias: hostKeyAliasOf(m.uuid), tmux: true },
		1,
	);
	return targets;
}

describe("the terminal of a machine that moves", () => {
	test("the enrolment, the host key alias and the name stay: the shell opens on box 2 as it did on box 1", async () => {
		m = await moveRig({ running: true });
		await addressed();
		const targets = enrolled();
		const before = await targets.resolve(MV);
		expect(before.hostKeyAlias).toBe(`neo-vm-${m.uuid}`);

		const job = await m.move();
		const view = await finished(m.rig.jobs, job.jobId);
		expect(view.state, view.message).toBe("succeeded");
		await m.rig.machines.refresh();
		await settle();

		expect(m.rig.machines.list().find((x) => x.name === MV)?.box).toBe(
			m.dstBox,
		);
		expect(targets.status({ id: m.uuid })).toMatchObject({
			enrolled: true,
			user: "user",
			tmux: true,
		});
		const after = await targets.resolve(MV);
		expect(after.hostKeyAlias).toBe(before.hostKeyAlias);
		expect(after.user).toBe("user");
		expect((await targets.targets()).map((t) => t.id)).toEqual([MV]);
	});

	test("going back keeps it too", async () => {
		m = await moveRig({ running: true });
		await addressed();
		const targets = enrolled();
		await finished(m.rig.jobs, (await m.move()).jobId);
		await finished(m.rig.jobs, (await m.moveBack()).jobId);
		await m.rig.machines.refresh();
		await settle();
		expect(targets.status({ id: m.uuid }).enrolled).toBe(true);
		expect((await targets.resolve(MV)).hostKeyAlias).toBe(`neo-vm-${m.uuid}`);
	});

	test("a move that fails and is undone loses nothing either", async () => {
		m = await moveRig({ running: true });
		await addressed();
		const targets = enrolled();
		m.dst.writeVolume = async () => {
			throw new Error("the link broke");
		};
		const view = await finished(m.rig.jobs, (await m.move()).jobId);
		expect(view.state).toBe("failed");
		await m.rig.machines.refresh();
		expect(targets.status({ id: m.uuid }).enrolled).toBe(true);
		expect((await targets.targets()).map((t) => t.id)).toEqual([MV]);
	});

	test("a machine that is gone from the list and comes back with the same UUID has its enrolment back", async () => {
		m = await moveRig();
		await addressed();
		const targets = enrolled();
		let listed = m.rig.machines.list();
		const hidden = new TerminalTargets({
			db: m.rig.db,
			machines: () => listed.filter((x) => x.id !== m.uuid),
		});
		// while it is on neither box (the moment between retire and define) it is no target, and nothing is forgotten
		expect(await hidden.targets()).toEqual([]);
		expect(hidden.status({ id: m.uuid }).enrolled).toBe(true);
		listed = m.rig.machines.list();
		expect((await targets.targets()).map((t) => t.id)).toEqual([MV]);
	});
});
