import type {
	AttachOptions,
	PtyAttachment,
	RemoteSession,
	TerminalDriver,
	TerminalSpec,
} from "@neo/host";
import type { DeviceInfo, TerminalTarget } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { TerminalRegistry } from "./registry.js";

// Sessions on machines (2b.6): the registry lists each target on its own, and a machine that is stopped or cannot be
// reached keeps its sessions `running`.

const device = (n: number): DeviceInfo => ({
	id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
	label: `Device ${n}`,
	kind: "desktop",
});

const open: Db[] = [];
afterEach(() => {
	for (const db of open.splice(0)) db.$client.close();
});

function rig() {
	const sessions = new Map<string, RemoteSession[]>([
		["host", []],
		["dev-box", []],
	]);
	const down = new Set<string>();
	let targets: TerminalTarget[] = [
		{ id: "host", label: "This host", kind: "host" },
		{ id: "dev-box", label: "dev-box", kind: "vm", state: "available" },
	];
	const calls: string[] = [];
	const driver: TerminalDriver = {
		async ensure(spec: TerminalSpec) {
			calls.push(`ensure ${spec.target} ${spec.id}`);
			sessions.get(spec.target)?.push({
				id: spec.id,
				name: `neo-${spec.id}`,
				createdAt: 0,
				attachedClients: 0,
				paneCommand: "bash",
				cwd: "/home/x",
			});
		},
		async list(target = "host") {
			calls.push(`list ${target}`);
			if (down.has(target)) throw new Error("ssh down");
			return (sessions.get(target) ?? []).map((s) => ({ ...s }));
		},
		async adopt(name: string, id: string, target = "host") {
			calls.push(`adopt ${target} ${name} ${id}`);
			const found = sessions.get(target)?.find((s) => s.name === name);
			if (found) {
				found.id = id;
				found.name = `neo-${id}`;
			}
		},
		async attach(_id: string, _o: AttachOptions): Promise<PtyAttachment> {
			throw new Error("not used");
		},
		async kill(id: string, target = "host") {
			calls.push(`kill ${target} ${id}`);
			if (down.has(target)) throw new Error("ssh down");
			const list = sessions.get(target) ?? [];
			const at = list.findIndex((s) => s.id === id);
			if (at >= 0) list.splice(at, 1);
		},
		async capture() {
			return "";
		},
		async targets() {
			return targets;
		},
	};
	const db = openDb(":memory:");
	open.push(db);
	runMigrations(db);
	let n = 0;
	let now = 1_000_000;
	const registry = new TerminalRegistry({
		db,
		driver,
		user: "user",
		userFor: (target) => (target === "dev-box" ? "devuser" : undefined),
		clock: () => now,
		newId: () => `session${String(n++).padStart(3, "0")}`,
	});
	return {
		registry,
		sessions,
		down,
		calls,
		setTargets: (next: TerminalTarget[]) => {
			targets = next;
		},
		advance: (ms: number) => {
			now += ms;
		},
	};
}

describe("sessions on a machine", () => {
	test("create runs on the machine, is listed there and carries the machine's account", async () => {
		const t = rig();
		const session = await t.registry.create({ target: "dev-box" });
		expect(session).toMatchObject({
			target: "dev-box",
			user: "devuser",
			state: "running",
		});
		expect(t.calls).toEqual([`ensure dev-box ${session.id}`, "list dev-box"]);
		expect(t.sessions.get("host")).toEqual([]);
	});

	test("kill goes to the machine the session lives on", async () => {
		const t = rig();
		const session = await t.registry.create({ target: "dev-box" });
		await t.registry.kill(session.id);
		expect(t.calls).toContain(`kill dev-box ${session.id}`);
		expect(t.registry.get(session.id)?.state).toBe("ended");
	});

	test("reconcile lists every available machine and ends only what its own listing no longer has", async () => {
		const t = rig();
		const onHost = await t.registry.create({ target: "host" });
		const onVm = await t.registry.create({ target: "dev-box" });
		t.advance(1000);
		t.sessions.set("dev-box", []);
		await t.registry.reconcile();
		expect(t.registry.get(onVm.id)?.state).toBe("ended");
		expect(t.registry.get(onHost.id)?.state).toBe("running");
	});

	test("a stopped machine is not asked and keeps its sessions running", async () => {
		const t = rig();
		const onVm = await t.registry.create({ target: "dev-box" });
		t.advance(1000);
		t.setTargets([
			{ id: "host", label: "This host", kind: "host" },
			{ id: "dev-box", label: "dev-box", kind: "vm", state: "stopped" },
		]);
		t.calls.length = 0;
		await t.registry.reconcile();
		expect(t.calls).toEqual(["list host"]);
		expect(t.registry.get(onVm.id)?.state).toBe("running");
	});

	test("an unreachable machine keeps its sessions running and is reported; the next good listing clears it", async () => {
		const t = rig();
		const onVm = await t.registry.create({ target: "dev-box" });
		const onHost = await t.registry.create({ target: "host" });
		t.advance(1000);
		t.down.add("dev-box");
		await t.registry.reconcile();
		expect(t.registry.get(onVm.id)?.state).toBe("running");
		expect(t.registry.get(onHost.id)?.state).toBe("running");
		expect([...t.registry.unreachable()]).toEqual(["dev-box"]);
		t.down.delete("dev-box");
		await t.registry.reconcile();
		expect(t.registry.unreachable().size).toBe(0);
	});

	test("a session someone started in the machine's tmux is adopted there, as that machine's", async () => {
		const t = rig();
		t.sessions.get("dev-box")?.push({
			id: null,
			name: "work",
			createdAt: 5,
			attachedClients: 0,
			paneCommand: "vim",
			cwd: "/home/devuser",
		});
		await t.registry.reconcile();
		const [adopted] = t.registry.list();
		expect(adopted).toMatchObject({
			name: "work",
			target: "dev-box",
			user: "devuser",
		});
		expect(t.calls.some((c) => c.startsWith("adopt dev-box work"))).toBe(true);
	});

	test("endTarget drops the machine's sessions from the list and leaves the machine alone", async () => {
		const t = rig();
		const onVm = await t.registry.create({ target: "dev-box" });
		const onHost = await t.registry.create({ target: "host" });
		t.registry.endTarget("dev-box");
		expect(t.registry.get(onVm.id)?.state).toBe("ended");
		expect(t.registry.get(onHost.id)?.state).toBe("running");
		expect(t.calls.some((c) => c.startsWith("kill"))).toBe(false);
	});

	test("the host failing to list is still an error for the caller", async () => {
		const t = rig();
		t.down.add("host");
		await expect(t.registry.reconcile()).rejects.toThrow("ssh down");
	});
});

// Sessions that outlived their tmux server (host and VM rebooted) or sit on a machine that is off: the rows must never
// be stuck. Ended rows can be removed, a running row on a machine nobody can reach can be forgotten, kill is idempotent.
describe("sessions whose machine or tmux is gone", () => {
	test("after a reboot the sessions end on the next reconcile and can be removed", async () => {
		const t = rig();
		const onHost = await t.registry.create({ target: "host" });
		const onVm = await t.registry.create({ target: "dev-box" });
		t.advance(1000);
		t.sessions.set("host", []);
		t.sessions.set("dev-box", []);
		await t.registry.reconcile();
		expect(t.registry.get(onHost.id)?.state).toBe("ended");
		expect(t.registry.get(onVm.id)?.state).toBe("ended");
		await t.registry.remove(onVm.id);
		expect(t.registry.get(onVm.id)).toBeUndefined();
		expect(t.registry.list().map((s) => s.id)).toEqual([onHost.id]);
	});

	test("killing an ended session is a no-op, killing a missing one says so", async () => {
		const t = rig();
		const s = await t.registry.create({ target: "host" });
		await t.registry.kill(s.id);
		await t.registry.kill(s.id);
		await expect(t.registry.kill("abcde12345")).rejects.toMatchObject({
			code: "NO_SESSION",
		});
	});

	test("kill on an unreachable machine fails with UNREACHABLE and leaves the row", async () => {
		const t = rig();
		const s = await t.registry.create({ target: "dev-box" });
		t.down.add("dev-box");
		await expect(t.registry.kill(s.id)).rejects.toMatchObject({
			code: "UNREACHABLE",
		});
		expect(t.registry.get(s.id)?.state).toBe("running");
	});

	test("the kill error names the machine by its label, and never says the host cannot be reached", async () => {
		const t = rig();
		const vm = await t.registry.create({ target: "dev-box" });
		t.setTargets([
			{ id: "host", label: "This host", kind: "host" },
			{ id: "dev-box", label: "Dev Box", kind: "vm", state: "available" },
		]);
		t.down.add("dev-box");
		await expect(t.registry.kill(vm.id)).rejects.toMatchObject({
			message: expect.stringContaining("Dev Box did not answer"),
		});
		const onHost = await t.registry.create({ target: "host" });
		t.down.add("host");
		const error = await t.registry.kill(onHost.id).catch((e: unknown) => e);
		expect(error).toMatchObject({ code: "KILL_FAILED" });
		expect((error as Error).message).not.toMatch(/reach|answer/);
		expect(t.registry.get(onHost.id)?.state).toBe("running");
	});

	test("forgetting a session of a machine that answers says to kill it instead", async () => {
		const t = rig();
		const s = await t.registry.create({ target: "dev-box" });
		await expect(
			t.registry.remove(s.id, { forget: true }),
		).rejects.toMatchObject({
			message: expect.stringContaining("kill it instead"),
		});
	});

	test("remove refuses a running session on a reachable machine", async () => {
		const t = rig();
		const s = await t.registry.create({ target: "dev-box" });
		await expect(t.registry.remove(s.id)).rejects.toMatchObject({
			code: "RUNNING",
		});
		await expect(
			t.registry.remove(s.id, { forget: true }),
		).rejects.toMatchObject({ code: "RUNNING" });
		expect(t.registry.get(s.id)?.state).toBe("running");
	});

	test("forget removes a running session of an unreachable machine without touching it", async () => {
		const t = rig();
		const s = await t.registry.create({ target: "dev-box" });
		t.down.add("dev-box");
		t.calls.length = 0;
		await t.registry.remove(s.id, { forget: true });
		expect(t.registry.get(s.id)).toBeUndefined();
		expect(t.calls.some((c) => c.startsWith("kill"))).toBe(false);
	});

	test("forget removes a running session of a stopped machine", async () => {
		const t = rig();
		const s = await t.registry.create({ target: "dev-box" });
		t.setTargets([
			{ id: "host", label: "This host", kind: "host" },
			{ id: "dev-box", label: "dev-box", kind: "vm", state: "stopped" },
		]);
		t.calls.length = 0;
		await t.registry.remove(s.id, { forget: true });
		expect(t.registry.get(s.id)).toBeUndefined();
		expect(t.calls).toEqual([]);
	});

	test("forget on a machine that answers but has lost the session just removes it", async () => {
		const t = rig();
		const s = await t.registry.create({ target: "dev-box" });
		t.sessions.set("dev-box", []);
		await t.registry.remove(s.id, { forget: true });
		expect(t.registry.get(s.id)).toBeUndefined();
	});

	test("remove of a missing session is NO_SESSION", async () => {
		const t = rig();
		await expect(t.registry.remove("abcde12345")).rejects.toMatchObject({
			code: "NO_SESSION",
		});
	});

	test("clearEnded removes only ended rows, of one target or of all", async () => {
		const t = rig();
		const a = await t.registry.create({ target: "host" });
		const b = await t.registry.create({ target: "dev-box" });
		const c = await t.registry.create({ target: "dev-box" });
		const alive = await t.registry.create({ target: "host" });
		await t.registry.kill(a.id);
		await t.registry.kill(b.id);
		await t.registry.kill(c.id);
		expect(t.registry.clearEnded("dev-box")).toBe(2);
		expect(
			t.registry
				.list()
				.map((s) => s.id)
				.sort(),
		).toEqual([a.id, alive.id].sort());
		expect(t.registry.clearEnded()).toBe(1);
		expect(t.registry.list().map((s) => s.id)).toEqual([alive.id]);
		expect(t.registry.clearEnded()).toBe(0);
	});

	test("removing and clearing tell the list watchers", async () => {
		const t = rig();
		const s = await t.registry.create({ target: "host" });
		await t.registry.kill(s.id);
		let changes = 0;
		t.registry.events.on("change", () => changes++);
		await t.registry.remove(s.id);
		expect(changes).toBe(1);
		t.registry.clearEnded();
		expect(changes).toBe(1);
	});
});

describe("sessions in a container", () => {
	const WEB = "0123456789ab";
	const withContainer = (t: ReturnType<typeof rig>) => {
		t.sessions.set(WEB, []);
		t.setTargets([
			{ id: "host", label: "This host", kind: "host" },
			{ id: "dev-box", label: "dev-box", kind: "vm", state: "available" },
			{ id: WEB, label: "web", kind: "container" },
		]);
	};

	test("create runs in the container and the session is listed from it", async () => {
		const t = rig();
		withContainer(t);
		const session = await t.registry.create({ target: WEB });
		expect(session).toMatchObject({ target: WEB, state: "running" });
		expect(t.calls).toEqual([`ensure ${WEB} ${session.id}`, `list ${WEB}`]);
	});

	test("a container that stopped (it is no target any more) ends its sessions at the next listing", async () => {
		const t = rig();
		withContainer(t);
		const inContainer = await t.registry.create({ target: WEB });
		const onHost = await t.registry.create({ target: "host" });
		t.advance(1000);
		t.sessions.set(WEB, []);
		t.setTargets([
			{ id: "host", label: "This host", kind: "host" },
			{ id: "dev-box", label: "dev-box", kind: "vm", state: "available" },
		]);
		t.calls.length = 0;
		await t.registry.reconcile();
		expect(t.calls).toContain(`list ${WEB}`);
		expect(t.registry.get(inContainer.id)?.state).toBe("ended");
		expect(t.registry.get(onHost.id)?.state).toBe("running");
	});

	test("a shell that exited ends its session while the container runs on", async () => {
		const t = rig();
		withContainer(t);
		const session = await t.registry.create({ target: WEB });
		t.advance(1000);
		t.sessions.set(WEB, []);
		await t.registry.reconcile();
		expect(t.registry.get(session.id)?.state).toBe("ended");
	});

	test("a listing that fails keeps the session running and does not fail the others", async () => {
		const t = rig();
		withContainer(t);
		const session = await t.registry.create({ target: WEB });
		t.advance(1000);
		t.down.add(WEB);
		await t.registry.reconcile();
		expect(t.registry.get(session.id)?.state).toBe("running");
	});

	test("an ended container session is not listed again once its row says ended", async () => {
		const t = rig();
		withContainer(t);
		const session = await t.registry.create({ target: WEB });
		await t.registry.kill(session.id);
		t.calls.length = 0;
		await t.registry.reconcile();
		expect(t.calls).not.toContain(`list ${WEB}`);
	});
});

describe("sessions on a box", () => {
	const BOX = "box-0a1b2c3d";
	const withBox = (t: ReturnType<typeof rig>) => {
		t.sessions.set(BOX, []);
		t.setTargets([
			{ id: "host", label: "This host", kind: "host" },
			{ id: BOX, label: "box-2", kind: "box", state: "available" },
		]);
	};

	test("a session is made on the box and survives a reconcile that lists it; one it no longer lists ends", async () => {
		const t = rig();
		withBox(t);
		const session = await t.registry.create({ target: BOX });
		expect(session).toMatchObject({ target: BOX, state: "running" });
		t.advance(1000);
		await t.registry.reconcile();
		expect(t.registry.get(session.id)?.state).toBe("running");
		t.sessions.set(BOX, []);
		await t.registry.reconcile();
		expect(t.registry.get(session.id)?.state).toBe("ended");
	});

	test("a box that does not answer keeps its sessions running, like a machine", async () => {
		const t = rig();
		withBox(t);
		const session = await t.registry.create({ target: BOX });
		t.advance(1000);
		t.down.add(BOX);
		await t.registry.reconcile();
		expect(t.registry.get(session.id)?.state).toBe("running");
		expect([...t.registry.unreachable()]).toEqual([BOX]);
	});

	test("closeTarget lets go of every device on the box's sessions and keeps the sessions (they live in the box's tmux)", async () => {
		const t = rig();
		withBox(t);
		const onBox = await t.registry.create({ target: BOX });
		const onHost = await t.registry.create({ target: "host" });
		t.registry.attach(onBox.id, device(1), "controller");
		t.registry.attach(onBox.id, device(2), "mirror");
		t.registry.attach(onHost.id, device(1), "controller");
		const detached: string[] = [];
		t.registry.events.on("detached", (e) =>
			detached.push(`${e.sessionId}:${e.deviceId}`),
		);
		t.registry.closeTarget(BOX);
		expect(detached.sort()).toEqual(
			[`${onBox.id}:${device(1).id}`, `${onBox.id}:${device(2).id}`].sort(),
		);
		const after = t.registry.get(onBox.id);
		expect(after?.state).toBe("running");
		expect(after?.controller).toBeNull();
		expect(after?.mirrors).toEqual([]);
		// another target's attachments stay
		expect(t.registry.get(onHost.id)?.controller).not.toBeNull();
	});

	test("endTarget ends the terminals of a box and tells the sockets", async () => {
		const t = rig();
		withBox(t);
		const session = await t.registry.create({ target: BOX });
		const ended: string[] = [];
		t.registry.events.on("ended", (e) => ended.push(e.sessionId));
		t.registry.endTarget(BOX);
		expect(ended).toEqual([session.id]);
	});
});
