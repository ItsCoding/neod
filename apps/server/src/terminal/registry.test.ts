import {
	type AttachOptions,
	createRealTerminal,
	type PtyAttachment,
	type RemoteSession,
	type TerminalDriver,
	type TerminalSpec,
} from "@neo/host";
import type { DeviceInfo } from "@neo/shared";
import { SessionId, TERMINAL_GONE } from "@neo/shared";
import { afterEach, describe, expect, test, vi } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { terminalAttachment } from "../db/schema.js";
import {
	CONTROLLER_TIMEOUT_MS,
	MAX_ATTACHMENTS,
	newSessionId,
	RECONCILE_MS,
	TerminalError,
	TerminalRegistry,
	type Timers,
} from "./registry.js";

const desktop: DeviceInfo = {
	id: "11111111-1111-4111-8111-111111111111",
	label: "Desktop · Chrome",
	kind: "desktop",
};
const phone: DeviceInfo = {
	id: "22222222-2222-4222-8222-222222222222",
	label: "Phone · Safari",
	kind: "phone",
};
const device = (n: number): DeviceInfo => ({
	id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
	label: `Device ${n}`,
	kind: "desktop",
});

/** A host with sessions in a list: what `tmux list-sessions` would say, nothing more. */
function fakeDriver() {
	const remote: RemoteSession[] = [];
	const calls: string[] = [];
	const driver: TerminalDriver & { remote: RemoteSession[] } = {
		remote,
		async ensure(spec: TerminalSpec) {
			calls.push(
				`ensure ${spec.id} ${spec.cwd ?? ""} ${spec.command ?? ""}`.trim(),
			);
			if (!remote.some((s) => s.id === spec.id)) {
				remote.push({
					id: spec.id,
					name: `neo-${spec.id}`,
					createdAt: 0,
					attachedClients: 0,
					paneCommand: "bash",
					cwd: spec.cwd ?? "/home/user",
				});
			}
		},
		async list() {
			return remote.map((s) => ({ ...s }));
		},
		async has(id: string) {
			return remote.some((s) => s.id === id) ? "running" : "no-session";
		},
		async adopt(name: string, id: string) {
			calls.push(`adopt ${name} ${id}`);
			const found = remote.find((s) => s.name === name);
			if (!found) throw new Error("no such session");
			found.id = id;
			found.name = `neo-${id}`;
		},
		async attach(_id: string, _options: AttachOptions): Promise<PtyAttachment> {
			throw new Error("not used");
		},
		async kill(id: string) {
			calls.push(`kill ${id}`);
			const at = remote.findIndex((s) => s.id === id);
			if (at >= 0) remote.splice(at, 1);
		},
		async capture() {
			return "";
		},
	};
	return { driver, calls };
}

function manualTimers() {
	const intervals = new Map<number, { cb: () => void; ms: number }>();
	let next = 1;
	const timers: Timers = {
		setInterval(cb, ms) {
			intervals.set(next, { cb, ms });
			return next++;
		},
		clearInterval(handle) {
			intervals.delete(handle as number);
		},
	};
	const fire = (ms: number) => {
		for (const t of intervals.values()) if (t.ms === ms) t.cb();
	};
	return { timers, intervals, fire };
}

const open: Db[] = [];
afterEach(() => {
	for (const db of open.splice(0)) db.$client.close();
});

function setup(
	db?: Db,
	driver = fakeDriver(),
	hostName?: () => string | undefined,
) {
	const database = db ?? openDb(":memory:");
	if (!db) {
		open.push(database);
		runMigrations(database);
	}
	let now = 1_000_000;
	const clock = {
		now: () => now,
		advance(ms: number) {
			now += ms;
		},
	};
	const manual = manualTimers();
	const errors: unknown[] = [];
	let n = 0;
	const registry = new TerminalRegistry({
		db: database,
		driver: driver.driver,
		user: "user",
		clock: clock.now,
		timers: manual.timers,
		onError: (e) => errors.push(e),
		newId: () => `session${String(n++).padStart(3, "0")}`,
		hostName,
	});
	const events: Array<[string, unknown]> = [];
	registry.events.on("moved", (e) => events.push(["moved", e]));
	registry.events.on("demoted", (e) => events.push(["demoted", e]));
	registry.events.on("detached", (e) => events.push(["detached", e]));
	registry.events.on("ended", (e) => events.push(["ended", e]));
	let changes = 0;
	registry.events.on("change", () => void changes++);
	return {
		registry,
		db: database,
		clock,
		manual,
		errors,
		events,
		changes: () => changes,
		...driver,
		remote: driver.driver.remote,
	};
}

describe("newSessionId", () => {
	test("is 10 chars of [a-z0-9] and different each time", () => {
		const ids = new Set(Array.from({ length: 200 }, newSessionId));
		expect(ids.size).toBe(200);
		for (const id of ids) expect(SessionId.safeParse(id).success).toBe(true);
	});
});

describe("create, rename, kill", () => {
	test("create makes the tmux session first, then the row, and tells watchers", async () => {
		const t = setup();
		const created = await t.registry.create({
			target: "host",
			cwd: "/srv/app",
			command: "htop",
		});
		expect(t.calls).toEqual(["ensure session000 /srv/app htop"]);
		expect(created).toEqual({
			id: "session000",
			name: "Session sess",
			target: "host",
			user: "user",
			cwd: "/srv/app",
			createdAt: 1_000_000,
			lastActivityAt: 1_000_000,
			paneCommand: "bash",
			named: false,
			number: 1,
			scrollbackLines: 5000,
			state: "running",
			controller: null,
			mirrors: [],
		});
		expect(t.registry.list()).toEqual([created]);
		expect(t.changes()).toBe(1);
	});

	test("create keeps the name it is given, and nothing if the host refuses", async () => {
		const t = setup();
		expect(
			(await t.registry.create({ name: "build", target: "host" })).name,
		).toBe("build");
		t.driver.ensure = async () => {
			throw new Error("ssh down");
		};
		await expect(t.registry.create({ target: "host" })).rejects.toThrow(
			"ssh down",
		);
		expect(t.registry.list()).toHaveLength(1);
	});

	test("rename, and no such session", async () => {
		const t = setup();
		const { id } = await t.registry.create({ target: "host" });
		expect(t.registry.rename(id, "logs").name).toBe("logs");
		expect(() => t.registry.rename("nope", "x")).toThrow(TerminalError);
	});

	test("kill kills on the host and takes the session out of the list at once", async () => {
		const t = setup();
		const { id } = await t.registry.create({ target: "host" });
		t.registry.attach(id, desktop, "controller");
		await t.registry.kill(id);
		expect(t.calls).toContain(`kill ${id}`);
		expect(t.registry.get(id)).toBeUndefined();
		expect(t.registry.list()).toEqual([]);
		expect(t.registry.goneBy(id)).toBe(TERMINAL_GONE.killed);
		// who was attached is told, and nothing is kept to be removed by hand
		expect(t.events).toContainEqual(["ended", { sessionId: id }]);
		// a second window asking the same is answered quietly, and tmux is not asked again
		await t.registry.kill(id);
		expect(t.calls.filter((c) => c.startsWith("kill"))).toHaveLength(1);
		await expect(t.registry.kill("abcde12345")).rejects.toThrow(TerminalError);
	});

	test("a session that ended by itself stays for a day, then goes", async () => {
		const t = setup();
		const { id } = await t.registry.create({ target: "host" });
		// last typed into long ago: the day counts from the end
		t.clock.advance(3 * 86_400_000);
		t.remote.length = 0;
		await t.registry.reconcile();
		expect(t.registry.get(id)?.state).toBe("ended");
		t.clock.advance(86_400_000 - 1);
		expect(t.registry.get(id)?.state).toBe("ended");
		t.clock.advance(1);
		expect(t.registry.get(id)).toBeUndefined();
		// nobody took it: an open tab of it keeps its last screen
		expect(t.registry.goneBy(id)).toBeUndefined();
	});

	test("says of an ended row the owner removes that they did", async () => {
		const t = setup();
		const ids: string[] = [];
		for (let i = 0; i < 4; i++)
			ids.push((await t.registry.create({ target: "host" })).id);
		t.clock.advance(1000);
		t.remote.length = 0;
		await t.registry.reconcile();
		const [removed, killed, cleared, too] = ids as [
			string,
			string,
			string,
			string,
		];
		await t.registry.remove(removed);
		await t.registry.kill(killed);
		expect(t.registry.clearEnded()).toBe(2);
		for (const id of [removed, killed, cleared, too])
			expect(t.registry.goneBy(id)).toBe(TERMINAL_GONE.removed);
	});
});

describe("clipboard history", () => {
	test("is dropped when the session is killed", async () => {
		const t = setup();
		const { id } = await t.registry.create({ target: "host" });
		t.registry.clipboard.add(id, "copied");
		expect(t.registry.clipboard.history(id).entries).toHaveLength(1);
		await t.registry.kill(id);
		expect(t.registry.clipboard.history(id)).toEqual({
			entries: [],
			dropped: 0,
		});
		// A late chunk from a stream that is still closing leaves nothing behind.
		expect(t.registry.clipboard.add(id, "late")).toBe("ignored");
		expect(t.registry.clipboard.add("nosuchsess", "x")).toBe("ignored");
		expect(t.registry.clipboard.history(id).entries).toEqual([]);
	});

	test("is dropped when the session vanishes from the host", async () => {
		const t = setup();
		const { id } = await t.registry.create({ target: "host" });
		t.registry.clipboard.add(id, "copied");
		t.clock.advance(1000);
		t.remote.splice(0);
		await t.registry.reconcile();
		expect(t.registry.get(id)?.state).toBe("ended");
		expect(t.registry.clipboard.history(id).entries).toEqual([]);
	});

	test("is dropped when the machine's terminal access is removed", async () => {
		const t = setup();
		const { id } = await t.registry.create({ target: "host" });
		t.registry.clipboard.add(id, "copied");
		t.registry.endTarget("host");
		expect(t.registry.clipboard.history(id).entries).toEqual([]);
	});

	test("is not in the database: no table holds the text", async () => {
		const t = setup();
		const { id } = await t.registry.create({ target: "host" });
		t.registry.clipboard.add(id, "very-secret-clipboard-text");
		const tables = t.db.$client
			.prepare("select name from sqlite_master where type = 'table'")
			.all() as Array<{ name: string }>;
		for (const { name } of tables) {
			const rows = t.db.$client.prepare(`select * from "${name}"`).all();
			expect(JSON.stringify(rows)).not.toContain("very-secret");
		}
	});
});

describe("roles", () => {
	async function running() {
		const t = setup();
		const { id } = await t.registry.create({ target: "host" });
		return { ...t, id };
	}

	test("the first control attach is the controller; a second one becomes a mirror", async () => {
		const t = await running();
		expect(t.registry.attach(t.id, desktop, "controller").role).toBe(
			"controller",
		);
		const second = t.registry.attach(t.id, phone, "controller");
		expect(second.role).toBe("mirror");
		expect(second.session.controller?.device).toEqual(desktop);
		expect(second.session.mirrors.map((m) => m.device)).toEqual([phone]);
	});

	test("mirror mode is always a mirror, even when nobody controls", async () => {
		const t = await running();
		expect(t.registry.attach(t.id, desktop, "mirror").role).toBe("mirror");
		expect(t.registry.get(t.id)?.controller).toBeNull();
	});

	test("reattaching the same device replaces its attachment and keeps its role", async () => {
		const t = await running();
		t.registry.attach(t.id, desktop, "controller");
		t.clock.advance(5000);
		const again = t.registry.attach(
			t.id,
			{ ...desktop, label: "Desktop · Firefox" },
			"controller",
		);
		expect(again.role).toBe("controller");
		expect(again.session.mirrors).toEqual([]);
		expect(again.session.controller?.device.label).toBe("Desktop · Firefox");
	});

	test("detach frees the controller; a mirror may then attach as controller", async () => {
		const t = await running();
		t.registry.attach(t.id, desktop, "controller");
		t.registry.attach(t.id, phone, "mirror");
		t.registry.detach(t.id, desktop.id);
		expect(t.registry.get(t.id)?.controller).toBeNull();
		expect(t.events).toContainEqual([
			"detached",
			{ sessionId: t.id, deviceId: desktop.id },
		]);
		expect(t.registry.attach(t.id, phone, "controller").role).toBe(
			"controller",
		);
		expect(t.registry.get(t.id)?.mirrors).toEqual([]);
	});

	test("detach of a device that is not attached does nothing", async () => {
		const t = await running();
		const before = t.changes();
		t.registry.detach(t.id, desktop.id);
		expect(t.changes()).toBe(before);
		expect(t.events).toEqual([]);
	});

	test("takeover: the mirror becomes the one controller, the old one is demoted and told", async () => {
		const t = await running();
		t.registry.attach(t.id, desktop, "controller");
		t.registry.attach(t.id, phone, "mirror");
		const session = t.registry.takeover(t.id, phone.id);
		expect(session.controller?.device).toEqual(phone);
		expect(session.mirrors.map((m) => m.device)).toEqual([desktop]);
		expect(t.events).toContainEqual([
			"moved",
			{ sessionId: t.id, from: desktop, to: phone },
		]);
		const controllers = t.db
			.select()
			.from(terminalAttachment)
			.all()
			.filter((a) => a.role === "controller");
		expect(controllers).toHaveLength(1);
	});

	test("takeover by the controller itself does nothing; by a device that is not attached fails", async () => {
		const t = await running();
		t.registry.attach(t.id, desktop, "controller");
		t.registry.takeover(t.id, desktop.id);
		expect(t.events).toEqual([]);
		expect(() => t.registry.takeover(t.id, phone.id)).toThrow(/not attached/);
	});

	test("takeover with no controller just takes control, with no 'moved'", async () => {
		const t = await running();
		t.registry.attach(t.id, phone, "mirror");
		expect(t.registry.takeover(t.id, phone.id).controller?.device).toEqual(
			phone,
		);
		expect(t.events).toEqual([]);
	});

	test("step down: the controller becomes a mirror and anyone may take over", async () => {
		const t = await running();
		t.registry.attach(t.id, desktop, "controller");
		const session = t.registry.stepDown(t.id, desktop.id);
		expect(session.controller).toBeNull();
		expect(session.mirrors.map((m) => m.device)).toEqual([desktop]);
		expect(t.registry.attach(t.id, phone, "controller").role).toBe(
			"controller",
		);
	});

	test("at most 8 devices; the 9th is refused, a reconnect of one of the 8 is not", async () => {
		const t = await running();
		for (let n = 1; n <= MAX_ATTACHMENTS; n++)
			t.registry.attach(t.id, device(n), "mirror");
		expect(() => t.registry.attach(t.id, device(9), "mirror")).toThrow(
			expect.objectContaining({ code: "TOO_MANY_ATTACHMENTS" }),
		);
		expect(
			t.registry.attach(t.id, device(3), "mirror").session.mirrors,
		).toHaveLength(8);
	});

	test("attach to a session that does not exist or has ended", async () => {
		const t = await running();
		expect(() =>
			t.registry.attach("nosuchsess", desktop, "controller"),
		).toThrow(expect.objectContaining({ code: "NO_SESSION" }));
		// its shell ends by itself
		t.remote.length = 0;
		t.clock.advance(1000);
		await t.registry.reconcile();
		expect(() => t.registry.attach(t.id, desktop, "controller")).toThrow(
			expect.objectContaining({ code: "ENDED" }),
		);
		// the owner ends it: there is nothing left to attach to
		await t.registry.kill(t.id);
		expect(() => t.registry.attach(t.id, desktop, "controller")).toThrow(
			expect.objectContaining({ code: "NO_SESSION" }),
		);
	});

	test("the gap since the device last detached is reported on reattach", async () => {
		const t = await running();
		expect(t.registry.attach(t.id, desktop, "controller").gapMs).toBeNull();
		t.registry.detach(t.id, desktop.id);
		t.clock.advance(192_000);
		expect(t.registry.attach(t.id, desktop, "controller").gapMs).toBe(192_000);
	});

	test("input and attach update the session's last activity; a ping does not", async () => {
		const t = await running();
		t.clock.advance(1000);
		t.registry.attach(t.id, desktop, "controller");
		expect(t.registry.get(t.id)?.lastActivityAt).toBe(1_001_000);
		t.clock.advance(1000);
		t.registry.seen(t.id, desktop.id);
		expect(t.registry.get(t.id)?.lastActivityAt).toBe(1_001_000);
		t.registry.seen(t.id, desktop.id, true);
		expect(t.registry.get(t.id)?.lastActivityAt).toBe(1_002_000);
	});
});

describe("controller timeout", () => {
	async function controlled() {
		const t = setup();
		const { id } = await t.registry.create({ target: "host" });
		t.registry.attach(id, desktop, "controller");
		t.registry.attach(id, phone, "mirror");
		return { ...t, id };
	}

	test("a controller silent for 60 s is demoted to a mirror by the sweep, and the registry says so", async () => {
		const t = await controlled();
		t.clock.advance(CONTROLLER_TIMEOUT_MS - 1);
		t.registry.sweep();
		expect(t.registry.get(t.id)?.controller?.device).toEqual(desktop);
		t.clock.advance(1);
		t.registry.sweep();
		const session = t.registry.get(t.id);
		expect(session?.controller).toBeNull();
		expect(session?.mirrors.map((m) => m.device.id).sort()).toEqual([
			desktop.id,
			phone.id,
		]);
		expect(t.events).toContainEqual([
			"demoted",
			{ sessionId: t.id, device: desktop },
		]);
	});

	test("a ping or input keeps the controller", async () => {
		const t = await controlled();
		t.clock.advance(50_000);
		t.registry.seen(t.id, desktop.id);
		t.clock.advance(50_000);
		t.registry.sweep();
		expect(t.registry.get(t.id)?.controller?.device).toEqual(desktop);
	});

	test("a mirror's silence is not a timeout", async () => {
		const t = await controlled();
		t.clock.advance(10 * CONTROLLER_TIMEOUT_MS);
		t.registry.seen(t.id, desktop.id);
		t.registry.sweep();
		expect(t.registry.get(t.id)?.mirrors.map((m) => m.device)).toEqual([phone]);
	});

	test("a control attach by another device takes a silent controller's place even before the sweep ran", async () => {
		const t = await controlled();
		t.clock.advance(CONTROLLER_TIMEOUT_MS);
		const third = device(3);
		expect(t.registry.attach(t.id, third, "controller").role).toBe(
			"controller",
		);
	});

	test("start sweeps on a timer", async () => {
		const t = await controlled();
		await t.registry.start();
		t.clock.advance(CONTROLLER_TIMEOUT_MS);
		t.manual.fire(5000);
		expect(t.registry.get(t.id)?.controller).toBeNull();
	});
});

describe("reconcile and restart", () => {
	test("a session that vanished from the host becomes ended, with its attachments gone", async () => {
		const t = setup();
		const { id } = await t.registry.create({ target: "host" });
		t.registry.attach(id, desktop, "controller");
		t.clock.advance(1000);
		t.remote.length = 0;
		await t.registry.reconcile();
		expect(t.registry.get(id)).toMatchObject({
			state: "ended",
			controller: null,
			mirrors: [],
		});
		expect(t.events).toContainEqual(["ended", { sessionId: id }]);
	});

	test("cwd and pane command follow the host", async () => {
		const t = setup();
		const { id } = await t.registry.create({ target: "host" });
		const r = t.remote[0];
		if (r) Object.assign(r, { cwd: "/tmp/x", paneCommand: "vim" });
		const before = t.changes();
		await t.registry.reconcile();
		expect(t.registry.get(id)).toMatchObject({
			cwd: "/tmp/x",
			paneCommand: "vim",
		});
		expect(t.changes()).toBe(before + 1);
		await t.registry.reconcile();
		expect(t.changes()).toBe(before + 1);
	});

	test("a neo-<id> session the registry does not know is adopted under the name of a new one", async () => {
		const t = setup();
		t.remote.push({
			id: "lostsessio",
			name: "neo-lostsessio",
			createdAt: 500,
			attachedClients: 0,
			paneCommand: "zsh",
			cwd: "/home/user",
		});
		await t.registry.reconcile();
		expect(t.registry.get("lostsessio")).toMatchObject({
			name: "Session lost",
			createdAt: 500,
			state: "running",
			user: "user",
		});
	});

	test("a session that was not started by neod gets an id on the host and shows under its own name", async () => {
		const t = setup();
		t.remote.push({
			id: null,
			name: "my work",
			createdAt: 700,
			attachedClients: 1,
			paneCommand: "bash",
			cwd: "/home/user/work",
		});
		await t.registry.reconcile();
		expect(t.calls).toEqual(["adopt my work session000"]);
		expect(t.registry.list()).toHaveLength(1);
		expect(t.registry.get("session000")).toMatchObject({
			name: "my work",
			cwd: "/home/user/work",
			createdAt: 700,
			state: "running",
		});
		await t.registry.reconcile();
		expect(t.registry.list()).toHaveLength(1);
	});

	test("a failed adopt is reported and retried next time, not fatal", async () => {
		const t = setup();
		t.remote.push({
			id: null,
			name: "gone",
			createdAt: 1,
			attachedClients: 0,
			paneCommand: null,
			cwd: "/",
		});
		t.driver.adopt = async () => {
			throw new Error("rename failed");
		};
		await t.registry.reconcile();
		expect(t.errors).toHaveLength(1);
		expect(t.registry.list()).toEqual([]);
	});

	test("a session created while a reconcile is in flight is not mistaken for a vanished one", async () => {
		const t = setup();
		let releaseEnsure: () => void = () => {};
		let releaseList: () => void = () => {};
		const realEnsure = t.driver.ensure.bind(t.driver);
		const realList = t.driver.list.bind(t.driver);
		t.driver.ensure = async (spec) => {
			await new Promise<void>((r) => (releaseEnsure = r));
			await realEnsure(spec);
		};
		let listCalls = 0;
		t.driver.list = async () => {
			const snapshot = await realList();
			if (listCalls++ === 0) await new Promise<void>((r) => (releaseList = r));
			return snapshot;
		};
		const creating = t.registry.create({ target: "host" });
		const reconciling = t.registry.reconcile();
		await Promise.resolve();
		t.clock.advance(10);
		releaseEnsure();
		const created = await creating;
		t.clock.advance(10);
		releaseList();
		await reconciling;
		expect(t.registry.get(created.id)?.state).toBe("running");
	});

	test("a fresh reconcile waits for the one in flight and lists the host again", async () => {
		const t = setup();
		const { id } = await t.registry.create({ target: "host" });
		t.clock.advance(1000);
		const realList = t.driver.list.bind(t.driver);
		let listCalls = 0;
		let releaseList: () => void = () => {};
		t.driver.list = async () => {
			const snapshot = await realList();
			if (listCalls++ === 0) await new Promise<void>((r) => (releaseList = r));
			return snapshot;
		};
		// This list() was taken while the session still existed...
		const stale = t.registry.reconcile();
		await Promise.resolve();
		await Promise.resolve();
		// ...then the shell exited.
		t.remote.length = 0;
		const fresh = t.registry.reconcile({ fresh: true });
		releaseList();
		await stale;
		await fresh;
		expect(listCalls).toBe(2);
		expect(t.registry.get(id)?.state).toBe("ended");
	});

	test("stop returns the reconcile in flight", async () => {
		const t = setup();
		await t.registry.create({ target: "host" });
		let releaseList: () => void = () => {};
		const realList = t.driver.list.bind(t.driver);
		t.driver.list = async () => {
			const snapshot = await realList();
			await new Promise<void>((r) => (releaseList = r));
			return snapshot;
		};
		void t.registry.reconcile();
		await Promise.resolve();
		let stopped = false;
		const stopping = t.registry.stop().then(() => {
			stopped = true;
		});
		await new Promise((r) => setImmediate(r));
		expect(stopped).toBe(false);
		releaseList();
		await stopping;
		expect(stopped).toBe(true);
	});

	test("stop leaves no key files behind when a reconcile is in flight", async () => {
		const open: string[] = [];
		const disposed: string[] = [];
		let n = 0;
		let release: () => void = () => {};
		const driver = createRealTerminal({
			loginUser: "user",
			identity: {
				async open() {
					const dir = `/run/neo/key-${n++}`;
					open.push(dir);
					return {
						keyFile: `${dir}/key`,
						knownHostsFile: `${dir}/known_hosts`,
						async dispose() {
							disposed.push(dir);
						},
					};
				},
			},
			async exec() {
				await new Promise<void>((resolve) => {
					release = resolve;
				});
				return { code: 0, stdout: "", stderr: "" };
			},
		});
		const db = openDb(":memory:");
		runMigrations(db);
		const registry = new TerminalRegistry({
			db,
			driver,
			user: "user",
			timers: manualTimers().timers,
		});
		try {
			void registry.reconcile().catch(() => {});
			await vi.waitFor(() => expect(open).toHaveLength(1));
			expect(disposed).toEqual([]);
			const stopping = registry.stop();
			release();
			await stopping;
			expect(disposed).toEqual(open);
		} finally {
			db.$client.close();
		}
	});

	test("start prunes the previous process's attachments and keeps everything else", async () => {
		const first = setup();
		const { id } = await first.registry.create({
			target: "host",
			name: "keep me",
		});
		first.registry.attach(id, desktop, "controller");
		first.registry.rename(id, "renamed");

		const second = setup(first.db, {
			driver: first.driver,
			calls: first.calls,
		});
		await second.registry.start();
		expect(second.registry.get(id)).toMatchObject({
			name: "renamed",
			state: "running",
			controller: null,
			mirrors: [],
		});
		expect(second.registry.attach(id, phone, "controller").role).toBe(
			"controller",
		);
	});

	test("after a restart, sessions that died meanwhile are ended and new host sessions are adopted", async () => {
		const first = setup();
		const { id } = await first.registry.create({ target: "host" });
		first.remote.length = 0;
		first.remote.push({
			id: "otherthing",
			name: "neo-otherthing",
			createdAt: 5,
			attachedClients: 0,
			paneCommand: null,
			cwd: "/",
		});
		const second = setup(first.db, {
			driver: first.driver,
			calls: first.calls,
		});
		second.clock.advance(1000);
		await second.registry.start();
		expect(second.registry.get(id)?.state).toBe("ended");
		expect(second.registry.get("otherthing")?.state).toBe("running");
	});

	test("start reconciles every 30 s; a failing reconcile is reported and keeps the sessions", async () => {
		const t = setup();
		const { id } = await t.registry.create({ target: "host" });
		await t.registry.start();
		// start does not wait for the whole first round: join it, so that the timer below starts a round of its own
		await t.registry.reconcile();
		expect(
			[...t.manual.intervals.values()].map((i) => i.ms).sort((a, b) => a - b),
		).toEqual([5000, RECONCILE_MS]);
		t.driver.list = async () => {
			throw new Error("ssh down");
		};
		t.manual.fire(RECONCILE_MS);
		await new Promise((r) => setImmediate(r));
		expect(t.errors).toHaveLength(1);
		expect(t.registry.get(id)?.state).toBe("running");
		t.registry.stop();
		expect(t.manual.intervals.size).toBe(0);
	});
});

describe("what a session is titled by", () => {
	const only = (t: ReturnType<typeof setup>) => t.remote[0] as RemoteSession;

	test("a session neod named is not the owner's; a rename makes it the owner's", async () => {
		const t = setup();
		const { id, named } = await t.registry.create({ target: "host" });
		expect(named).toBe(false);
		expect(t.registry.rename(id, "build").named).toBe(true);
	});

	test("a typed name is the owner's; a name sent without saying so is judged by what it says", async () => {
		const t = setup();
		const typed = await t.registry.create({
			target: "host",
			name: "build",
			named: true,
		});
		expect(typed.named).toBe(true);
		const sent = await t.registry.create({ target: "host", name: "This host" });
		expect(sent).not.toHaveProperty("named");
	});

	test("an adopted session keeps the name its owner gave it in tmux", async () => {
		const t = setup();
		t.remote.push({
			id: null,
			name: "my work",
			createdAt: 700,
			attachedClients: 1,
			paneCommand: "bash",
			cwd: "/home/user/work",
		});
		await t.registry.reconcile();
		expect(t.registry.list()[0]).toMatchObject({
			name: "my work",
			named: true,
		});
	});

	test("the repository follows the listing and stays while a listing cannot say", async () => {
		const t = setup();
		const { id } = await t.registry.create({ target: "host", cwd: "/srv/app" });
		const repo = () => t.registry.get(id)?.repo;
		only(t).repo = "app";
		await t.registry.reconcile();
		expect(repo()).toBe("app");
		const changes = t.changes();
		// the folder could not be looked at this time
		delete only(t).repo;
		await t.registry.reconcile();
		expect(repo()).toBe("app");
		expect(t.changes()).toBe(changes);
		// another folder, and nothing is known of it: not the old one's repository
		only(t).cwd = "/tmp";
		await t.registry.reconcile();
		expect(repo()).toBeUndefined();
		only(t).repo = "tmp";
		await t.registry.reconcile();
		only(t).repo = null;
		await t.registry.reconcile();
		expect(repo()).toBeUndefined();
	});

	test("a session gets the smallest number no live session of its target has, and keeps it", async () => {
		const t = setup();
		const a = await t.registry.create({ target: "host" });
		const b = await t.registry.create({ target: "host" });
		const elsewhere = await t.registry.create({ target: "0123456789ab" });
		expect([a.number, b.number, elsewhere.number]).toEqual([1, 2, 1]);
		await t.registry.kill(a.id);
		expect(t.registry.title(b.id)?.name).toBe("This host 2");
		expect((await t.registry.create({ target: "host" })).number).toBe(1);
		await t.registry.reconcile();
		expect(t.registry.get(a.id)).toBeUndefined();
		expect(t.registry.get(b.id)?.number).toBe(2);
	});

	test("adopted sessions are numbered oldest first", async () => {
		const t = setup();
		for (const [name, createdAt] of [
			["newer", 900],
			["older", 700],
		] as const)
			t.remote.push({
				id: null,
				name,
				createdAt,
				attachedClients: 0,
				paneCommand: "bash",
				cwd: "/home/user",
			});
		await t.registry.reconcile();
		expect(t.registry.list().map((s) => [s.name, s.number])).toEqual([
			["older", 1],
			["newer", 2],
		]);
	});

	test("rows from before get their numbers when they are next listed, oldest first", async () => {
		const t = setup();
		const insert = t.db.$client.prepare(
			`insert into terminal_session (id, name, target, user, cwd, created_at, last_activity_at, scrollback_lines, pane_command)
			 values (?, ?, 'host', 'user', '/home/user', ?, 1, 5000, 'bash')`,
		);
		for (const [id, createdAt] of [
			["newer00000", 200],
			["older00000", 100],
			["gone000000", 50],
		] as const) {
			insert.run(id, id, createdAt);
			if (id !== "gone000000")
				t.remote.push({
					id,
					name: `neo-${id}`,
					createdAt,
					attachedClients: 0,
					paneCommand: "bash",
					cwd: "/home/user",
				});
		}
		expect(t.registry.get("newer00000")).not.toHaveProperty("number");
		await t.registry.reconcile();
		expect(t.registry.get("older00000")?.number).toBe(1);
		expect(t.registry.get("newer00000")?.number).toBe(2);
		// found gone by that listing: it gets one no session of its target has
		expect(t.registry.get("gone000000")).toMatchObject({
			state: "ended",
			number: 3,
		});
	});

	test("a session that is listed again takes a free number if a running one has its old one; a running one keeps its own", async () => {
		const t = setup();
		const a = await t.registry.create({ target: "host" });
		const listed = t.remote.splice(0);
		t.clock.advance(1);
		await t.registry.reconcile();
		expect(t.registry.get(a.id)?.state).toBe("ended");
		const b = await t.registry.create({ target: "host" });
		expect(b.number).toBe(1);
		t.remote.push(...listed);
		await t.registry.reconcile();
		expect(t.registry.get(a.id)).toMatchObject({
			state: "running",
			number: 2,
		});
		expect(t.registry.get(b.id)?.number).toBe(1);
	});

	test("a session that is listed again keeps a number nobody took", async () => {
		const t = setup();
		await t.registry.create({ target: "host" });
		const b = await t.registry.create({ target: "host" });
		const listed = t.remote.splice(1);
		t.clock.advance(1);
		await t.registry.reconcile();
		t.remote.push(...listed);
		await t.registry.reconcile();
		expect(t.registry.get(b.id)).toMatchObject({
			state: "running",
			number: 2,
		});
	});

	// else a renamed machine turns neod's own name into one the owner seems to have chosen
	test("a name neod made up follows the machine's new label", async () => {
		const t = setup();
		let label = "web-02";
		t.driver.targets = async () => [{ id: "host", label, kind: "host" }];
		const said = await t.registry.create({
			target: "host",
			name: "web-02",
			named: false,
		});
		// the shell of a container and an older web build do not say
		const unsaid = await t.registry.create({ target: "host", name: "web-02" });
		const other = await t.registry.create({ target: "host", name: "web-01" });
		expect([said.named, unsaid.named]).toEqual([false, false]);
		expect(other).not.toHaveProperty("named");
		label = "web-prod";
		await t.registry.reconcile();
		expect(t.registry.title(said.id)?.name).toBe("web-prod");
		expect(t.registry.title(unsaid.id)?.name).toBe("web-prod 2");
		expect(t.registry.title(other.id)?.name).toBe("web-01");
	});

	test("the title for a push says program, repository and, among alike, the machine", async () => {
		const t = setup();
		const a = await t.registry.create({ target: "host", cwd: "/srv/app" });
		expect(t.registry.title(a.id)?.full).toBe("This host");
		Object.assign(only(t), { paneCommand: "npm", repo: "app" });
		await t.registry.reconcile();
		expect(t.registry.title(a.id)).toEqual({
			name: "npm · app",
			subtitle: "This host",
			full: "npm · app",
		});
		expect(t.registry.title("nosuchsess")).toBeUndefined();
	});

	test("this server is titled by the name its owner gave it, also one given later", async () => {
		let name: string | undefined;
		const t = setup(undefined, fakeDriver(), () => name);
		const older = await t.registry.create({ target: "host" });
		expect(t.registry.title(older.id)?.full).toBe("This host");
		name = "Attic";
		expect(t.registry.title(older.id)?.full).toBe("Attic");
		// the web shows that name and may send it back as the session's: neod's own words, not the owner's
		const sent = await t.registry.create({ target: "host", name: "Attic" });
		expect(sent.named).toBe(false);
		expect(t.registry.title(sent.id)?.full).toBe("Attic 2");
	});

	// an ended session keeps its last title: a push must not count it as one to tell apart
	test("the title for a push adds no machine because of an ended session", async () => {
		const t = setup();
		const a = await t.registry.create({ target: "host", cwd: "/srv/app" });
		Object.assign(only(t), { paneCommand: "npm", repo: "app" });
		await t.registry.reconcile();
		await t.registry.kill(a.id);
		const b = await t.registry.create({ target: "host", cwd: "/srv/app" });
		Object.assign(only(t), { paneCommand: "npm", repo: "app" });
		await t.registry.reconcile();
		expect(t.registry.title(b.id)?.full).toBe("npm · app");
	});
});
