import type {
	AttachOptions,
	PtyAttachment,
	RemoteSession,
	TerminalDriver,
	TerminalSpec,
} from "@neo/host";
import {
	type DeviceInfo,
	hostKeyChangedText,
	NeoError,
	type TerminalTarget,
} from "@neo/shared";
import { afterEach, describe, expect, test, vi } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { RECONCILE_MS, TerminalRegistry } from "./registry.js";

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
		async has(id: string, target = "host") {
			if (down.has(target)) throw new Error("ssh down");
			return sessions.get(target)?.some((s) => s.id === id)
				? "running"
				: "no-session";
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
	const errors: unknown[] = [];
	const make = (
		more: {
			noteListed?: (t: string, e?: unknown) => void;
			serverBlocked?: (t: string) => boolean;
		} = {},
	) =>
		new TerminalRegistry({
			db,
			driver,
			user: "user",
			userFor: (target) => (target === "dev-box" ? "devuser" : undefined),
			clock: () => now,
			newId: () => `session${String(n++).padStart(3, "0")}`,
			onError: (e) => errors.push(e),
			...more,
		});
	return {
		registry: make(),
		/** The same sessions in a registry with more options. */
		restart: make,
		driver,
		errors,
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
		expect(t.registry.get(session.id)).toBeUndefined();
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
		// neither was ended: a tab that loses one later must not be told the owner ended it
		expect(t.registry.goneBy(vm.id)).toBeUndefined();
		expect(t.registry.goneBy(onHost.id)).toBeUndefined();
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

	test("a machine whose listing hangs does not delay the listing of the next", async () => {
		const t = rig();
		t.setTargets([
			{ id: "host", label: "This host", kind: "host" },
			{ id: "asleep", label: "asleep", kind: "vm", state: "available" },
			{ id: "dev-box", label: "dev-box", kind: "vm", state: "available" },
		]);
		const list = t.driver.list.bind(t.driver);
		let release = () => {};
		t.driver.list = async (target) => {
			if (target === "asleep")
				await new Promise<void>((resolve) => {
					release = resolve;
				});
			return list(target);
		};
		const round = t.registry.reconcile();
		await vi.waitFor(() => expect(t.calls).toContain("list dev-box"));
		release();
		await round;
	});

	// the tab of a shell that ended is told after this look: a sleeping machine must not hold it up
	test("a look at one computer does not wait for a round that hangs on another", async () => {
		const t = rig();
		const onHost = await t.registry.create({ target: "host" });
		await t.registry.create({ target: "dev-box" });
		const list = t.driver.list.bind(t.driver);
		let release: (() => void) | undefined;
		t.driver.list = async (target) => {
			if (target === "dev-box")
				await new Promise<void>((resolve) => {
					release = resolve;
				});
			return list(target);
		};
		const round = t.registry.reconcile();
		await vi.waitFor(() => expect(release).toBeDefined());
		t.sessions.set("host", []);
		t.advance(1_000);
		await t.registry.look("host");
		expect(t.registry.get(onHost.id)?.state).toBe("ended");
		release?.();
		await round;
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
		// these three end by themselves: their shells exit, and the next look finds them gone
		t.sessions.set(
			"host",
			t.sessions.get("host")?.filter((s) => s.id !== a.id) ?? [],
		);
		t.sessions.set("dev-box", []);
		t.advance(1000);
		await t.registry.reconcile();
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
		t.sessions.set("host", []);
		t.advance(1000);
		await t.registry.reconcile();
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

/** Whether `work` is over within a second: a start that waits for a silent computer never is. */
const overSoon = (work: Promise<unknown>): Promise<boolean> =>
	Promise.race([
		work.then(() => true),
		new Promise<boolean>((resolve) => setTimeout(resolve, 1_000, false)),
	]);

// neod starts the registry in an `onReady` hook, and Fastify fails the whole start when one takes 10 s.
describe("start, with a computer that never answers", () => {
	const far: [string, TerminalTarget][] = [
		[
			"a machine",
			{ id: "dev-box", label: "dev-box", kind: "vm", state: "available" },
		],
		[
			"a box",
			{ id: "box-0000000a", label: "shed", kind: "box", state: "available" },
		],
		[
			"a saved server",
			{ id: "srv-0000000a", label: "web", kind: "server", state: "available" },
		],
	];

	test.each(far)("%s does not hold it up", async (_what, target) => {
		const t = rig();
		t.sessions.set(target.id, []);
		t.setTargets([{ id: "host", label: "This host", kind: "host" }, target]);
		const there = await t.registry.create({ target: target.id });
		const gone = await t.registry.create({ target: "host" });
		t.sessions.set("host", [
			{
				id: null,
				name: "work",
				createdAt: 5,
				attachedClients: 0,
				paneCommand: "bash",
				cwd: "/",
			},
		]);
		t.advance(1_000);

		let answer: () => void = () => {};
		const answered = new Promise<void>((resolve) => {
			answer = resolve;
		});
		let asked = 0;
		const list = t.driver.list.bind(t.driver);
		t.driver.list = async (id) => {
			if (id === target.id) {
				asked++;
				await answered;
			} else await new Promise((resolve) => setImmediate(resolve));
			return list(id);
		};
		const before = t.registry.get(there.id);

		expect(await overSoon(t.registry.start())).toBe(true);
		// this host's sessions are right already: the dead one has ended, the one started outside neo is listed
		expect(t.registry.get(gone.id)?.state).toBe("ended");
		expect(
			t.registry.list().filter((s) => s.target === "host" && s.name === "work"),
		).toMatchObject([{ state: "running" }]);
		expect(t.registry.get(there.id)).toEqual(before);

		// the periodic round joins the one in flight
		const periodic = t.registry.reconcile();
		await vi.waitFor(() => expect(asked).toBe(1));
		let stopped = false;
		const stopping = t.registry.stop().then(() => {
			stopped = true;
		});
		await new Promise((resolve) => setImmediate(resolve));
		expect(stopped).toBe(false);
		answer();
		await periodic;
		await stopping;
		expect(asked).toBe(1);
		expect(t.registry.get(there.id)).toEqual(before);
	});

	test("a host that cannot be listed is reported and does not fail the start", async () => {
		const t = rig();
		t.down.add("host");
		expect(await overSoon(t.registry.start())).toBe(true);
		expect(t.errors).toHaveLength(1);
		await t.registry.stop();
	});
});

describe("saved servers, one asked alone and the wait between tries", () => {
	const A = "srv-0000000a";
	const B = "srv-0000000b";
	const server = (id: string): TerminalTarget => ({
		id,
		label: id,
		kind: "server",
		state: "available",
	});
	const two = async () => {
		const t = rig();
		t.sessions.set(A, []);
		t.sessions.set(B, []);
		t.setTargets([
			{ id: "host", label: "This host", kind: "host" },
			server(A),
			server(B),
		]);
		const onA = await t.registry.create({ target: A });
		const onB = await t.registry.create({ target: B });
		t.advance(1_000);
		return { t, onA, onB };
	};

	// neod did not ask such a server, so it must not say that the server did not answer
	test("a kill on a server with a refused password says that neod does not sign in there", async () => {
		const { t, onA } = await two();
		const registry = t.restart({ serverBlocked: (target) => target === A });
		t.down.add(A);
		await expect(registry.kill(onA.id)).rejects.toMatchObject({
			code: "UNREACHABLE",
			message: `neod does not sign in to ${A} while its saved password is refused, so the session could not be killed; it may still be running there`,
		});
		expect(registry.get(onA.id)?.state).toBe("running");
	});

	// a changed host key, no sign-in, a key that is gone: neod's sentence says what happened, "did not answer" would not
	test("a kill that fails with neod's own sentence says that one, and nothing else the failure holds", async () => {
		const { t, onA } = await two();
		const kept =
			"The session could not be killed; it may still be running there";
		const failWith = async (error: Error) => {
			t.driver.kill = async () => {
				throw error;
			};
			return t.registry.kill(onA.id).then(
				() => "killed",
				(thrown: Error) => thrown.message,
			);
		};
		const changed = hostKeyChangedText("web-02");
		expect(await failWith(new NeoError("CONFLICT", changed))).toBe(
			`${changed} ${kept}`,
		);
		expect(
			await failWith(
				new NeoError("UNAVAILABLE", "web-02 did not answer in time"),
			),
		).toBe(`web-02 did not answer in time. ${kept}`);
		// any other failure may repeat what the server wrote
		expect(await failWith(new Error("tmux kill-session failed: PLANTED"))).toBe(
			`${A} did not answer, so the session could not be killed; it may still be running there`,
		);
		expect(t.registry.get(onA.id)?.state).toBe("running");
	});

	// the listing of a refused or silent server fails, but the shell runs in this process and can be ended
	test("a shell neod holds is not forgotten, whatever the server's listing says", async () => {
		const { t, onA } = await two();
		t.driver.kept = (id) => id === onA.id;
		t.down.add(A);
		await expect(
			t.registry.remove(onA.id, { forget: true }),
		).rejects.toMatchObject({
			code: "RUNNING",
			message: "neod holds this shell; kill it instead",
		});
		expect(t.registry.get(onA.id)?.state).toBe("running");
	});

	// a tab whose shell ended is told only after its server was asked: the others, dead ones too, must not hold it up
	test("a fresh look at one server does not wait for the others", async () => {
		const { t, onA, onB } = await two();
		const list = t.driver.list.bind(t.driver);
		t.driver.list = async (id) => {
			if (id === B) await new Promise(() => {});
			return list(id);
		};
		t.sessions.set(A, []);
		void t.registry.reconcile();

		expect(
			await overSoon(t.registry.reconcile({ fresh: true, servers: A })),
		).toBe(true);
		expect(t.registry.get(onA.id)?.state).toBe("ended");
		expect(t.registry.get(onB.id)?.state).toBe("running");
	});

	// ten tabs on one server end together: not ten listings one after the other
	test("one waiting listing answers every look that was asked for before it started", async () => {
		const { t, onA } = await two();
		const list = t.driver.list.bind(t.driver);
		const answers: (() => void)[] = [];
		t.driver.list = async (id) => {
			if (id === A) await new Promise<void>((resolve) => answers.push(resolve));
			return list(id);
		};
		const look = () => t.registry.reconcile({ fresh: true, servers: A });
		const first = look();
		await vi.waitFor(() => expect(answers).toHaveLength(1));
		// the first listing is out: it cannot answer what ends from now on
		t.sessions.set(A, []);
		const later = Array.from({ length: 10 }, look);
		answers[0]?.();
		await first;
		await vi.waitFor(() => expect(answers).toHaveLength(2));
		answers[1]?.();
		await Promise.all(later);
		expect(answers).toHaveLength(2);
		expect(t.registry.get(onA.id)?.state).toBe("ended");
	});

	test("a server that did not answer waits from the end of the try, not from the start of the round", async () => {
		const { t } = await two();
		const list = t.driver.list.bind(t.driver);
		let asked = 0;
		t.driver.list = async (id) => {
			if (id !== A) return list(id);
			asked += 1;
			// the try itself took longer than the first wait
			t.advance(RECONCILE_MS + 5_000);
			throw new Error("unreachable");
		};
		await t.registry.reconcile();
		await t.registry.reconcile();
		expect(asked).toBe(1);
		t.advance(RECONCILE_MS);
		await t.registry.reconcile();
		expect(asked).toBe(2);
	});

	test("how each listing of a server went is told", async () => {
		const noted: [string, string | undefined][] = [];
		const { t } = await two();
		const registry = t.restart({
			noteListed: (target, error) =>
				noted.push([target, (error as Error | undefined)?.message]),
		});
		t.down.add(B);
		await registry.reconcile();
		expect(noted.sort()).toEqual([
			[A, undefined],
			[B, "ssh down"],
		]);
	});

	test("a server that will not say whether a session still runs keeps it, is noted and waits", async () => {
		const noted: [string, string | undefined][] = [];
		const { t, onA } = await two();
		const registry = t.restart({
			noteListed: (target, error) =>
				noted.push([target, (error as Error | undefined)?.message]),
		});
		// the listing misses it, and the question by name gets no answer
		t.sessions.set(A, []);
		let asked = 0;
		t.driver.has = async () => {
			asked += 1;
			throw new Error("no certain answer");
		};
		await registry.reconcile();
		expect(registry.get(onA.id)).toMatchObject({
			state: "running",
			answering: { state: "silent", retrySeconds: RECONCILE_MS / 1000 },
		});
		expect(noted).toContainEqual([A, "no certain answer"]);
		await registry.reconcile();
		expect(asked).toBe(1);
	});

	test("a shell neod keeps on a server that does not answer says both", async () => {
		const { t, onA } = await two();
		t.driver.kept = (id) => id === onA.id;
		t.down.add(A);
		await t.registry.reconcile();
		expect(t.registry.get(onA.id)).toMatchObject({
			state: "running",
			kept: true,
			answering: { state: "silent" },
		});
	});

	test("a session neod keeps itself says so, on a saved server only", async () => {
		const { t, onA, onB } = await two();
		const onHost = await t.registry.create({ target: "host" });
		t.driver.kept = (id) => id === onA.id || id === onHost.id;
		expect(t.registry.get(onA.id)?.kept).toBe(true);
		expect(t.registry.get(onB.id)?.kept).toBeUndefined();
		expect(t.registry.get(onHost.id)?.kept).toBeUndefined();
	});
});

describe("start, with a tmux on this host that does not answer", () => {
	afterEach(() => vi.useRealTimers());

	test.each(["list", "has"] as const)(
		"a %s that never returns does not hold it up beyond a few seconds",
		async (call) => {
			const t = rig();
			const { id } = await t.registry.create({ target: "host" });
			// the listing misses it, so it is asked about
			t.sessions.set("host", []);
			t.advance(1_000);
			let answer: () => void = () => {};
			const answered = new Promise<void>((resolve) => {
				answer = resolve;
			});
			const list = t.driver.list.bind(t.driver);
			const has = t.driver.has.bind(t.driver);
			if (call === "list")
				t.driver.list = async (target) => {
					await answered;
					return list(target);
				};
			else
				t.driver.has = async (session, target) => {
					await answered;
					return has(session, target);
				};

			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			let started = false;
			const starting = t.registry.start().then(() => {
				started = true;
			});
			// well under the 10 s Fastify gives the hook
			await vi.advanceTimersByTimeAsync(5_000);
			expect(started).toBe(true);
			await starting;
			expect(t.registry.get(id)?.state).toBe("running");

			// the round goes on, and its answer counts when it comes
			answer();
			await t.registry.reconcile();
			expect(t.registry.get(id)?.state).toBe("ended");
			await t.registry.stop();
		},
	);
});
