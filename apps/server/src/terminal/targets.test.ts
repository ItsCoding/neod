import type { Machine } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { TerminalTargets } from "./targets.js";

const UUID = "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a61";
const ALIAS = `neo-vm-${UUID}`;

const open: Db[] = [];
afterEach(() => {
	for (const db of open.splice(0)) db.$client.close();
});

function rig(initial: Partial<Machine>[] = []) {
	const db = openDb(":memory:");
	open.push(db);
	runMigrations(db);
	let machines = initial as Machine[];
	const targets = new TerminalTargets({ db, machines: () => machines });
	return {
		db,
		targets,
		set: (next: Partial<Machine>[]) => {
			machines = next as Machine[];
		},
	};
}

const box = (over: Partial<Machine> = {}): Partial<Machine> => ({
	id: UUID,
	name: "dev-box",
	state: "running",
	ip: "192.168.122.41",
	...over,
});

describe("terminal targets", () => {
	test("resolve uses the machine's current address, the account and the host key alias of the enrolment", async () => {
		const t = rig([box()]);
		t.targets.save(
			{ id: UUID, name: "dev-box" },
			{ user: "devuser", hostKeyAlias: ALIAS, tmux: true },
			1,
		);
		expect(await t.targets.resolve("dev-box")).toEqual({
			host: "192.168.122.41",
			port: 22,
			user: "devuser",
			hostKeyAlias: ALIAS,
		});
		// A new lease needs nothing else: same alias, new address.
		t.set([box({ ip: "192.168.122.77" })]);
		expect(await t.targets.resolve("dev-box")).toMatchObject({
			host: "192.168.122.77",
			hostKeyAlias: ALIAS,
		});
	});

	test("a machine that is not enrolled, stopped, gone or without an address is not resolved", async () => {
		const t = rig([box()]);
		await expect(t.targets.resolve("dev-box")).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		t.targets.save(
			{ id: UUID, name: "dev-box" },
			{ user: "devuser", hostKeyAlias: ALIAS, tmux: false },
			1,
		);
		t.set([box({ state: "stopped" })]);
		await expect(t.targets.resolve("dev-box")).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("not running"),
		});
		t.set([box({ ip: null })]);
		await expect(t.targets.resolve("dev-box")).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("no address"),
		});
		t.set([]);
		await expect(t.targets.resolve("dev-box")).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});

	test("targets lists the enrolled machines with their state; a renamed machine keeps its enrolment", async () => {
		const t = rig([box()]);
		t.targets.save(
			{ id: UUID, name: "dev-box" },
			{ user: "devuser", hostKeyAlias: ALIAS, tmux: true },
			1,
		);
		expect(await t.targets.targets()).toEqual([
			{ id: "dev-box", label: "dev-box", kind: "vm", state: "available" },
		]);
		t.set([box({ state: "stopped" })]);
		expect((await t.targets.targets())[0]?.state).toBe("stopped");
		t.set([box({ ip: null })]);
		expect((await t.targets.targets())[0]?.state).toBe("unreachable");
		t.set([box({ name: "build-box" })]);
		expect((await t.targets.targets())[0]?.id).toBe("build-box");
		expect(await t.targets.resolve("build-box")).toMatchObject({
			user: "devuser",
		});
	});

	test("a new machine can take the name of a deleted enrolled one; the old row and alias are returned and gone", async () => {
		const OLD = "11111111-2222-4333-8444-555555555555";
		const t = rig([box({ id: OLD })]);
		t.targets.save(
			{ id: OLD, name: "dev-box" },
			{ user: "devuser", hostKeyAlias: `neo-vm-${OLD}`, tmux: true },
			1,
		);
		// The machine is deleted: it is no target any more, though its row is still there.
		t.set([]);
		expect(await t.targets.targets()).toEqual([]);
		// A new machine of the same name (new uuid) is enrolled: no UNIQUE failure.
		t.set([box()]);
		const dropped = t.targets.save(
			{ id: UUID, name: "dev-box" },
			{ user: "devuser", hostKeyAlias: ALIAS, tmux: false },
			2,
		);
		expect(dropped).toEqual([`neo-vm-${OLD}`]);
		expect(t.targets.status({ id: OLD }).enrolled).toBe(false);
		expect(t.targets.status({ id: UUID }).enrolled).toBe(true);
		expect(await t.targets.resolve("dev-box")).toMatchObject({
			hostKeyAlias: ALIAS,
		});
	});

	test("status, a second enrolment replaces the first, remove forgets and says which alias to forget", () => {
		const t = rig([box()]);
		expect(t.targets.status({ id: UUID })).toEqual({
			enrolled: false,
			user: null,
			tmux: null,
		});
		t.targets.save(
			{ id: UUID, name: "dev-box" },
			{ user: "devuser", hostKeyAlias: ALIAS, tmux: false },
			1,
		);
		t.targets.save(
			{ id: UUID, name: "dev-box" },
			{ user: "other", hostKeyAlias: ALIAS, tmux: true },
			2,
		);
		expect(t.targets.status({ id: UUID })).toEqual({
			enrolled: true,
			user: "other",
			tmux: true,
		});
		expect(t.targets.userOf("dev-box")).toBe("other");
		expect(t.targets.remove({ id: UUID })).toBe(ALIAS);
		expect(t.targets.remove({ id: UUID })).toBeNull();
		expect(t.targets.userOf("dev-box")).toBeUndefined();
	});

	test("the tmux flag survives a new service (a restart of neod); a row from before is unknown", () => {
		const t = rig([box()]);
		t.targets.save(
			{ id: UUID, name: "dev-box" },
			{ user: "devuser", hostKeyAlias: ALIAS, tmux: false },
			1,
		);
		const again = new TerminalTargets({
			db: t.db,
			machines: () => [box()] as Machine[],
		});
		expect(again.status({ id: UUID }).tmux).toBe(false);
		expect(again.setTmux({ id: UUID }, true, 5)).toBe(true);
		const later = new TerminalTargets({
			db: t.db,
			machines: () => [box()] as Machine[],
		});
		expect(later.status({ id: UUID }).tmux).toBe(true);
		expect(
			later.setTmux({ id: "0b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a99" }, true, 6),
		).toBe(false);
		t.db.$client.exec("UPDATE vm_terminal_target SET tmux_present = NULL");
		expect(later.status({ id: UUID }).tmux).toBeNull();
	});

	test("a session command that found no tmux is remembered by the resolver, by the machine's name", () => {
		const t = rig([box()]);
		t.targets.save(
			{ id: UUID, name: "dev-box" },
			{ user: "devuser", hostKeyAlias: ALIAS, tmux: true },
			1,
		);
		t.targets.tmuxMissing("dev-box");
		expect(t.targets.status({ id: UUID }).tmux).toBe(false);
		// An unknown target is ignored.
		t.targets.tmuxMissing("nobody");
	});
});
