import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex, PassThrough } from "node:stream";
import type { BoxSession, BoxTransport } from "@neo/host";
import type { AgentHello } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createAgentOps, hashMachineId, readBoxInfo } from "../agent/ops.js";
import { runAgentSession } from "../agent/session.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { LookStore } from "../look/store.js";
import { SecretStore } from "../secrets/store.js";
import { ADOPTION_VALID_MS } from "./adoption.js";
import {
	controlKeyName,
	hashSecret,
	makeBoxKeys,
	readyHmac,
	saveBoxKeys,
} from "./keys.js";
import type { PackedRelease } from "./release.js";
import {
	BoxService,
	type BoxServiceDeps,
	OFFLINE_ATTENTION_MS,
	PLANNED_OFFLINE_MS,
} from "./service.js";
import { BoxStore, type StoredBox } from "./store.js";

// The box service over `BoxConnection`s that talk to a real agent session (the agent's own code) through in-memory streams, so a
// box can be switched off and on, refuse, or answer another release, with no process and no ssh.

const HOST_KEY =
	"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOZ3jrOxVDTkqVNn2Zy5pcTrmWDtq1mDkXxlpX8kQ1Dp";
const RELEASE: PackedRelease = {
	file: "neo-1.0.0-linux-amd64.tar.gz",
	path: "/x/neo-1.0.0-linux-amd64.tar.gz",
	sha256: "e".repeat(64),
	size: 1,
	arch: "amd64",
};
const MACHINE_ID = hashMachineId("machine-of-box-2");
const ROUTES =
	"Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT\neth0\t00000000\t0101A8C0\t0003\t0\t0\t100\t00000000\t0\t0\t0\n";

/** One box's agent: switch it off and on, change its release, make it refuse; it records the helper calls box 1 makes. */
class FakeBox {
	up = true;
	release = "1.0.0";
	machineId = MACHINE_ID;
	/** What ssh would say when it fails (empty: just no answer). */
	failure = "";
	helperCalls: string[] = [];
	helperArgs: unknown[] = [];
	/** Docker as the box reports it; null while it is not there. */
	docker: { version: string; compose: string } | "off" | null = null;
	/** How often box.info was asked. */
	infoAsked = 0;
	/** The account the box says its terminal opens (`null`: it does not know). */
	loginUser: string | null = "user";
	helperFails = false;
	/** While set, every helper call waits for it (a slow box); the ones in flight are counted. */
	helperGate: Promise<void> | null = null;
	helperActive = 0;
	helperMostActive = 0;
	opened = 0;
	disposed = 0;
	private readonly sessions = new Set<{ kill(): void }>();

	transport(): BoxTransport & { dispose(): Promise<void> } {
		return {
			open: () => this.open(),
			dispose: async () => {
				this.disposed += 1;
			},
		};
	}

	/** Cuts every session that is open (the box went away). */
	dropAll(): void {
		for (const session of [...this.sessions]) session.kill();
	}

	private open(): BoxSession {
		this.opened += 1;
		const toAgent = new PassThrough();
		const fromAgent = new PassThrough();
		const stderr = new PassThrough();
		const stream = new Duplex({
			read() {
				fromAgent.resume();
			},
			write(chunk, _encoding, callback) {
				toAgent.write(chunk, (error) => callback(error ?? undefined));
			},
			final(callback) {
				toAgent.end(() => callback());
			},
			destroy(error, callback) {
				fromAgent.destroy();
				toAgent.destroy();
				callback(error);
			},
		});
		fromAgent.on("data", (chunk: Buffer) => {
			if (!stream.push(chunk)) fromAgent.pause();
		});
		fromAgent.on("end", () => stream.push(null));
		const handle = { kill: () => stream.destroy() };
		if (!this.up) {
			stderr.end(this.failure);
			fromAgent.end();
			return {
				stream,
				stderr,
				done: Promise.resolve({ code: 255 }),
				kill: handle.kill,
			};
		}
		this.sessions.add(handle);
		const hello: AgentHello = {
			v: 1,
			release: this.release,
			machineId: this.machineId,
			role: "worker",
		};
		const done = runAgentSession({
			input: toAgent,
			output: fromAgent,
			hello,
			ops: createAgentOps({
				info: () => {
					this.infoAsked += 1;
					return readBoxInfo({
						readFile: async (path) => {
							if (path === "/proc/net/route") return ROUTES;
							throw new Error("none");
						},
						hostName: () => "box-2",
						kernel: () => "6.12.0",
						uptime: () => 10,
						threads: () => 8,
						totalMemory: () => 32_000_000_000,
						diskFree: async () => 900_000_000_000,
						docker: async () => this.docker,
						interfaces: () => ({
							eth0: [
								{
									address: "192.168.1.20",
									netmask: "255.255.255.0",
									family: "IPv4",
									mac: "02:00:00:00:00:20",
									internal: false,
									cidr: "192.168.1.20/24",
								},
							],
						}),
					});
				},
				now: Date.now,
				loginUser: async () => this.loginUser,
				helper: {
					call: async (op, args) => {
						this.helperCalls.push(op);
						this.helperArgs.push(args);
						this.helperActive += 1;
						this.helperMostActive = Math.max(
							this.helperMostActive,
							this.helperActive,
						);
						try {
							await this.helperGate;
							if (this.helperFails) throw new Error("no");
							return { ok: true };
						} finally {
							this.helperActive -= 1;
						}
					},
				},
			}),
			log: () => {},
		}).then((end) => {
			this.sessions.delete(handle);
			fromAgent.end();
			return { code: end.code };
		});
		return { stream, stderr, done, kill: handle.kill };
	}
}

let dir: string;
const cleanup: Array<() => void | Promise<void>> = [];
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-box-service-"));
});
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
	rmSync(dir, { recursive: true, force: true });
});

function rig(over: Partial<BoxServiceDeps> = {}) {
	const db = openDb(":memory:");
	cleanup.push(() => {
		db.$client.close();
	});
	runMigrations(db);
	const store = new BoxStore(db);
	const secrets = new SecretStore(db, Buffer.alloc(32, 3));
	let now = 10_000_000;
	const box = new FakeBox();
	const woken: Array<[string, string]> = [];
	const service = new BoxService({
		store,
		secrets,
		clock: () => now,
		release: "1.0.0",
		tmpDir: dir,
		local: () => ({ name: "neo-host", address: "192.168.1.10" }),
		transportFor: () => box.transport(),
		timing: {
			reconnectMs: [10],
			pingIntervalMs: 50,
			pingDeadMs: 5000,
			helloTimeoutMs: 2000,
			stableMs: 10_000,
		},
		admitTimeoutMs: 1500,
		wake: async (mac, name) => {
			woken.push([mac, name]);
		},
		adoption: {
			panelBase: (origin) => origin ?? null,
			panelAddresses: async () => ["192.168.1.10"],
			release: async () => RELEASE,
			self: () => ({ machineId: "f".repeat(32), addresses: ["192.168.1.10"] }),
		},
		...over,
	});
	cleanup.push(() => service.stop());
	return {
		service,
		store,
		secrets,
		box,
		woken,
		advance: (ms: number) => {
			now += ms;
		},
	};
}

/** Stores a box the way an earlier run left it (its keys are in the secret store). */
function seed(
	r: ReturnType<typeof rig>,
	id = "box-0000000a",
	over: Partial<StoredBox> = {},
): StoredBox {
	saveBoxKeys(r.secrets, id, makeBoxKeys());
	const row: StoredBox = {
		id,
		name: "box-2",
		color: "teal",
		address: "192.168.1.20",
		port: 22,
		hostKey: HOST_KEY,
		machineId: MACHINE_ID,
		mac: null,
		release: null,
		terminalEnabled: true,
		createdAt: 1,
		lastSeenAt: null,
		...over,
	};
	r.store.insert(row);
	return row;
}

async function until(
	test: () => boolean,
	what: string,
	ms = 3000,
): Promise<void> {
	const end = Date.now() + ms;
	while (!test()) {
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
		await new Promise((r) => setTimeout(r, 5));
	}
}

const linkOf = (r: ReturnType<typeof rig>, id: string) =>
	r.service.list().find((b) => b.id === id)?.link;

/** The whole way in: the owner asks, the box proves itself. */
async function adopt(r: ReturnType<typeof rig>, name = "box-2") {
	const start = await r.service.startAdoption(
		{ name, color: "teal" },
		"https://192.168.1.10",
	);
	const secret = start.command.split(" ").pop() ?? "";
	const body = { machineId: MACHINE_ID, port: 22, hostKey: HOST_KEY };
	await r.service.adoption.ready(
		start.id,
		{ ...body, hmac: readyHmac(hashSecret(secret), body) },
		"192.168.1.20",
	);
	return start.id;
}

describe("adding a box", () => {
	test("the box is stored only after its first hello, then shows online with what it told", async () => {
		const r = rig();
		expect(r.store.list()).toEqual([]);
		const id = await adopt(r);
		expect(r.service.adoptionState(id)).toBe("done");
		expect(r.store.get(id)).toMatchObject({
			name: "box-2",
			address: "192.168.1.20",
			hostKey: HOST_KEY,
			machineId: MACHINE_ID,
			release: "1.0.0",
		});
		await until(() => r.store.get(id)?.mac === "02:00:00:00:00:20", "the MAC");
		const [own, added] = r.service.list();
		expect(own).toMatchObject({
			id: "local",
			name: "neo-host",
			link: "online",
		});
		expect(added).toMatchObject({
			id,
			name: "box-2",
			color: "teal",
			address: "192.168.1.20",
			link: "online",
			release: "1.0.0",
			threads: 8,
			memoryBytes: 32_000_000_000,
			diskFreeBytes: 900_000_000_000,
			terminalEnabled: true,
			canWake: true,
		});
		expect(r.service.connection(id).state.link).toBe("online");
	});

	test("a box that does not answer is not stored, and its keys are gone", async () => {
		const r = rig({ admitTimeoutMs: 200 });
		r.box.up = false;
		r.box.failure =
			"ssh: connect to host 192.168.1.20 port 22: Connection refused";
		const start = await r.service.startAdoption(
			{ name: "box-2", color: "teal" },
			"https://192.168.1.10",
		);
		const body = { machineId: MACHINE_ID, port: 22, hostKey: HOST_KEY };
		const secret = start.command.split(" ").pop() ?? "";
		await expect(
			r.service.adoption.ready(
				start.id,
				{ ...body, hmac: readyHmac(hashSecret(secret), body) },
				"192.168.1.20",
			),
		).rejects.toMatchObject({
			message: expect.stringContaining("could not connect"),
		});
		expect(r.store.list()).toEqual([]);
		expect(r.secrets.has(controlKeyName(start.id))).toBe(false);
		expect(r.service.adoptionState(start.id)).toMatchObject({
			failed: expect.stringContaining("could not connect"),
		});
		await until(() => r.box.disposed === 1, "the transport to be disposed");
	});

	test("another computer that answers than the one that was set up is not stored", async () => {
		const r = rig();
		r.box.machineId = hashMachineId("another machine");
		await expect(adopt(r)).rejects.toMatchObject({
			message: expect.stringContaining("not the one that was set up"),
		});
		expect(r.store.list()).toEqual([]);
		expect(r.service.list()).toHaveLength(1);
		await until(() => r.box.disposed === 1, "the transport to be disposed");
	});

	test("an adoption that ran out is reported as such", async () => {
		const r = rig();
		const start = await r.service.startAdoption(
			{ name: "box-2", color: "teal" },
			"https://192.168.1.10",
		);
		r.advance(ADOPTION_VALID_MS + 1);
		expect(r.service.adoptionState(start.id)).toBe("expired");
	});
});

describe("Docker on a box", () => {
	test("is null while the box has none, is asked again, and shows the versions once it is there", async () => {
		const r = rig({ dockerPollMs: 10 });
		const { id } = seed(r);
		await r.service.start();
		const view = () => r.service.list().find((b) => b.id === id);
		await until(() => view()?.docker === null, "the first answer");
		expect(r.service.list()[0]).not.toHaveProperty("docker");
		r.box.docker = { version: "28.5.1", compose: "2.40.0" };
		await until(() => view()?.docker?.version === "28.5.1", "Docker");
		expect(view()?.docker).toEqual({ version: "28.5.1", compose: "2.40.0" });
	});

	test("is not told for a box that left Docker out, and that box is not asked again", async () => {
		const r = rig({ dockerPollMs: 10 });
		r.box.docker = "off";
		const { id } = seed(r);
		await r.service.start();
		const view = () => r.service.list().find((b) => b.id === id);
		await until(() => (view()?.threads ?? 0) === 8, "the first answer");
		expect(view()).not.toHaveProperty("docker");
		const asked = r.box.infoAsked;
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(r.box.infoAsked).toBe(asked);
	});

	test("is not told for a box that is away", async () => {
		const r = rig({ dockerPollMs: 10 });
		const { id } = seed(r);
		await r.service.start();
		const view = () => r.service.list().find((b) => b.id === id);
		await until(() => view()?.docker === null, "the first answer");
		r.box.up = false;
		r.box.dropAll();
		await until(() => view()?.link === "offline", "offline");
		expect(view()).not.toHaveProperty("docker");
	});
});

describe("connection", () => {
	test("a box that is not there is NOT_FOUND, this server is UNAVAILABLE", () => {
		const r = rig();
		expect(() => r.service.connection("box-0000000b")).toThrowError(
			expect.objectContaining({ code: "NOT_FOUND" }),
		);
		expect(() => r.service.connection("local")).toThrowError(
			expect.objectContaining({ code: "UNAVAILABLE" }),
		);
	});
});

describe("start and stop", () => {
	test("start connects every stored box; stop ends the connections and disposes the transports", async () => {
		const r = rig();
		const row = seed(r);
		await r.service.start();
		await until(() => linkOf(r, row.id) === "online", "online");
		const conn = r.service.connection(row.id);
		await r.service.stop();
		expect(r.box.disposed).toBe(1);
		expect(conn.state.link).toBe("offline");
	});

	test("key folders that a crashed server left are removed at start", async () => {
		const r = rig();
		mkdirSync(join(dir, "neo-box-leftover"));
		await r.service.start();
		expect(readdirSync(dir)).toEqual([]);
	});

	test("a stored box whose key is gone is shown as refused, not connected", async () => {
		const r = rig();
		const row = seed(r);
		r.secrets.delete(controlKeyName(row.id));
		await r.service.start();
		expect(r.service.list()[1]).toMatchObject({
			link: "refused",
			reason: "The key for this box is missing",
		});
		expect(r.service.attention()[0]).toMatchObject({
			level: "error",
			detail: expect.stringContaining(`Remove ${row.name} in Settings`),
		});
		expect(r.box.opened).toBe(0);
	});
});

describe("offline and back", () => {
	test("goes offline when the box goes away, keeps the time it was last seen, and comes back by itself", async () => {
		const r = rig();
		const row = seed(r);
		await r.service.start();
		await until(() => linkOf(r, row.id) === "online", "online");
		const changes: number[] = [];
		r.service.onChange(() => changes.push(1));
		r.box.up = false;
		r.box.dropAll();
		await until(() => linkOf(r, row.id) === "offline", "offline");
		const seenAway = r.service.list()[1]?.since;
		await new Promise((resolve) => setTimeout(resolve, 60));
		// retries do not move the time the box went away
		expect(r.service.list()[1]?.since).toBe(seenAway);
		expect(changes.length).toBeGreaterThan(0);
		r.box.up = true;
		await until(() => linkOf(r, row.id) === "online", "online again");
		expect(r.service.list()[1]?.reason).toBeNull();
	});

	test("attention comes after 2 minutes away and goes when the box is back", async () => {
		const r = rig();
		const row = seed(r);
		await r.service.start();
		await until(() => linkOf(r, row.id) === "online", "online");
		expect(r.service.attention()).toEqual([]);
		r.box.up = false;
		r.box.dropAll();
		await until(() => linkOf(r, row.id) !== "online", "away");
		r.advance(OFFLINE_ATTENTION_MS - 1000);
		expect(r.service.attention()).toEqual([]);
		r.advance(2000);
		expect(r.service.attention()).toEqual([
			expect.objectContaining({
				id: `box-offline:${row.id}`,
				level: "warn",
				title: "box-2 is offline",
			}),
		]);
		r.box.up = true;
		await until(() => linkOf(r, row.id) === "online", "online again");
		expect(r.service.attention()).toEqual([]);
	});

	test("one the owner switched off raises nothing and says so; one they restarted has to come back", async () => {
		const T0 = 10_000_000;
		const state = { action: "poweroff" as "poweroff" | "reboot" | null };
		const r = rig({
			expected: {
				get: () =>
					state.action && {
						action: state.action,
						at: T0,
						bootId: null,
						asksPassword: true,
					},
				clear: () => {
					state.action = null;
				},
			},
		});
		const row = seed(r);
		await r.service.start();
		await until(() => linkOf(r, row.id) === "online", "online");
		// it was told, and has not gone yet
		expect(r.service.list()[1]).not.toHaveProperty("expected");
		r.box.up = false;
		r.box.dropAll();
		await until(() => linkOf(r, row.id) !== "online", "away");
		expect(r.service.list()[1]?.expected).toEqual({
			action: "poweroff",
			at: T0,
		});
		r.advance(24 * 3_600_000);
		expect(r.service.attention()).toEqual([]);
		state.action = "reboot";
		expect(r.service.attention()).toEqual([
			expect.objectContaining({
				id: `box-offline:${row.id}`,
				title: "box-2 has not come back",
				detail: expect.stringMatching(
					/You restarted it on .+ UTC, .+encrypted: it may be waiting for the password/,
				),
			}),
		]);
		r.advance(-24 * 3_600_000 + 9 * 60_000);
		expect(r.service.attention()).toEqual([]);
	});

	test("a host key that changed is raised at once, and the connection is not retried", async () => {
		const r = rig();
		const row = seed(r);
		r.box.up = false;
		r.box.failure = "Host key verification failed.";
		await r.service.start();
		await until(() => linkOf(r, row.id) === "refused", "refused");
		expect(r.service.attention()).toEqual([
			expect.objectContaining({
				id: `box-refused:${row.id}`,
				level: "error",
			}),
		]);
		const opened = r.box.opened;
		await new Promise((resolve) => setTimeout(resolve, 80));
		expect(r.box.opened).toBe(opened);
	});

	test("another release is shown as a mismatch and raises nothing", async () => {
		const r = rig();
		const row = seed(r);
		r.box.release = "0.9.0";
		await r.service.start();
		await until(() => linkOf(r, row.id) === "mismatch", "mismatch");
		expect(r.service.attention()).toEqual([]);
		expect(r.store.get(row.id)?.release).toBe("0.9.0");
	});
});

describe("rename", () => {
	test("changes the name and colour, and refuses a name in use whatever its case", async () => {
		const r = rig();
		seed(r, "box-0000000a", { name: "box-2" });
		seed(r, "box-0000000b", { name: "kitchen", machineId: "9".repeat(32) });
		const seen: number[] = [];
		r.service.onChange(() => seen.push(1));
		r.service.rename("box-0000000a", { name: "Garage", color: "red" });
		expect(r.store.get("box-0000000a")).toMatchObject({
			name: "Garage",
			color: "red",
		});
		expect(seen).toHaveLength(1);
		expect(() =>
			r.service.rename("box-0000000a", { name: "KITCHEN", color: "red" }),
		).toThrowError(expect.objectContaining({ code: "CONFLICT" }));
		r.service.rename("box-0000000a", { name: "garage", color: "blue" });
		expect(() =>
			r.service.rename("box-000000ff", { name: "x", color: "red" }),
		).toThrowError(expect.objectContaining({ code: "NOT_FOUND" }));
	});
});

describe("this server's name and colour", () => {
	/** A service whose first row is stored, the way `createBoxes` wires it. */
	function named(hostName = "neo-host") {
		const db = openDb(":memory:");
		cleanup.push(() => {
			db.$client.close();
		});
		runMigrations(db);
		const look = new LookStore(db);
		const r = rig({
			local: () => ({
				address: "192.168.1.10",
				...look.local(),
				name: look.local().name ?? hostName,
			}),
			renameLocal: (input) => look.renameLocal(input, hostName),
		});
		return { ...r, look, own: () => r.service.list()[0] };
	}
	const conflict = expect.objectContaining({
		code: "CONFLICT",
		message: "That name is already in use",
	});

	test("is the host name and blue until the owner changes it", () => {
		const r = named();
		expect(r.own()).toMatchObject({
			id: "local",
			name: "neo-host",
			color: "blue",
		});
		expect(r.own()).not.toHaveProperty("colorPicked");
		const seen: number[] = [];
		r.service.onChange(() => seen.push(1));
		r.service.rename("local", { name: "Big one", color: "#aa3300" });
		expect(seen).toHaveLength(1);
		expect(r.own()).toMatchObject({
			name: "Big one",
			color: "#aa3300",
			colorPicked: true,
		});
	});

	test("a name is used once, across this server and the boxes, both ways", () => {
		const r = named();
		seed(r, "box-0000000a", { name: "kitchen" });
		expect(() =>
			r.service.rename("local", { name: "Kitchen", color: "red" }),
		).toThrowError(conflict);
		expect(() =>
			r.service.rename("box-0000000a", { name: "NEO-HOST", color: "red" }),
		).toThrowError(conflict);
		r.service.rename("local", { name: "Attic", color: "red" });
		expect(() =>
			r.service.rename("box-0000000a", { name: "attic", color: "red" }),
		).toThrowError(conflict);
		// the host name is free once this server is called something else, and taking it back then needs it free
		r.service.rename("box-0000000a", { name: "neo-host", color: "red" });
		expect(() =>
			r.service.rename("local", { name: "neo-host", color: "red" }),
		).toThrowError(conflict);
	});

	test("the colour alone changes, also while the host name is longer than a name may be", () => {
		const long = `neo-host-${"x".repeat(45)}`;
		const r = named(long);
		seed(r, "box-0000000a", { name: "box-2" });
		r.service.rename("local", { color: "teal" });
		expect(r.own()).toMatchObject({ name: long, color: "teal" });
		// the name was not sent, so none is stored: it still follows the host name
		expect(r.look.local()).toEqual({ color: "teal" });
		r.service.rename("box-0000000a", { color: "sand" });
		expect(r.store.get("box-0000000a")).toMatchObject({
			name: "box-2",
			color: "sand",
		});
		expect(() =>
			r.service.rename("local", { name: `${long}y`, color: "teal" }),
		).toThrow();
		// only this server can be without a colour
		expect(() =>
			r.service.rename("box-0000000a", { color: null }),
		).toThrowError(expect.objectContaining({ code: "INVALID" }));
		expect(r.store.get("box-0000000a")).toMatchObject({ color: "sand" });
		r.service.rename("local", { color: null });
		expect(r.own()).not.toHaveProperty("colorPicked");
	});

	test("a new colour is not refused for a name both had before", () => {
		const r = named();
		seed(r, "box-0000000a", { name: "neo-host" });
		r.service.rename("local", { name: "neo-host", color: "red" });
		r.service.rename("box-0000000a", { name: "neo-host", color: "sand" });
		expect(r.store.get("box-0000000a")?.color).toBe("sand");
		expect(r.own()?.color).toBe("red");
	});

	test("no box is added under this server's name, also when it was taken meanwhile", async () => {
		const r = named();
		await expect(
			r.service.startAdoption(
				{ name: "Neo-Host", color: "teal" },
				"https://192.168.1.10",
			),
		).rejects.toThrowError(conflict);
		const start = await r.service.startAdoption(
			{ name: "Attic", color: "teal" },
			"https://192.168.1.10",
		);
		r.service.rename("local", { name: "attic", color: "blue" });
		const secret = start.command.split(" ").pop() ?? "";
		const body = { machineId: MACHINE_ID, port: 22, hostKey: HOST_KEY };
		await expect(
			r.service.adoption.ready(
				start.id,
				{ ...body, hmac: readyHmac(hashSecret(secret), body) },
				"192.168.1.20",
			),
		).rejects.toThrowError("The name was taken in the meantime");
		expect(r.store.list()).toEqual([]);
	});

	test("the other actions of a box still refuse this server", async () => {
		const r = named();
		const invalid = expect.objectContaining({ code: "INVALID" });
		await expect(r.service.remove("local", { forget: true })).rejects.toEqual(
			invalid,
		);
		await expect(r.service.wake("local")).rejects.toEqual(invalid);
		await expect(r.service.reboot("local")).rejects.toThrowError();
		await expect(r.service.shutdown("local")).rejects.toThrowError();
		await expect(r.service.setTerminal("local", false)).rejects.toThrowError();
		expect(() => r.service.retryUpdate("local")).toThrowError(invalid);
	});
});

describe("remove", () => {
	test("an online box is asked to let go; then its row, keys and connection are gone", async () => {
		const r = rig();
		const row = seed(r);
		await r.service.start();
		await until(() => linkOf(r, row.id) === "online", "online");
		await expect(r.service.remove(row.id, { forget: false })).resolves.toEqual({
			released: true,
		});
		expect(r.box.helperCalls).toEqual(["box.release"]);
		expect(r.store.get(row.id)).toBeUndefined();
		expect(r.secrets.has(controlKeyName(row.id))).toBe(false);
		expect(r.service.list()).toHaveLength(1);
		expect(r.box.disposed).toBe(1);
		expect(() => r.service.connection(row.id)).toThrowError(
			expect.objectContaining({ code: "NOT_FOUND" }),
		);
	});

	test("an offline box is removed without a call; the owner is told it was not released", async () => {
		const r = rig();
		const row = seed(r);
		r.box.up = false;
		await r.service.start();
		await until(() => linkOf(r, row.id) === "offline", "offline");
		await expect(r.service.remove(row.id, { forget: false })).resolves.toEqual({
			released: false,
		});
		expect(r.box.helperCalls).toEqual([]);
		expect(r.store.get(row.id)).toBeUndefined();
		expect(r.secrets.has(controlKeyName(row.id))).toBe(false);
	});

	test("an online box that cannot let go is not removed, so the owner can try again", async () => {
		const r = rig();
		const row = seed(r);
		await r.service.start();
		await until(() => linkOf(r, row.id) === "online", "online");
		r.box.helperFails = true;
		await expect(
			r.service.remove(row.id, { forget: false }),
		).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: expect.stringContaining("sudo neo box leave"),
		});
		expect(r.store.get(row.id)).toBeDefined();
		expect(r.secrets.has(controlKeyName(row.id))).toBe(true);
		r.box.helperFails = false;
		await expect(r.service.remove(row.id, { forget: false })).resolves.toEqual({
			released: true,
		});
	});

	// The machines of a box come with the milestone that places a machine on a box: it must pass `machinesOn` to the service
	// (wire.ts gives none yet), or a box with machines is removed without the warning.
	test.todo(
		"remove is refused in the app while the box has machines, through the wiring",
	);

	/** The refusal of a removal for a box that is online or away. */
	async function refusal(online: boolean, kept = true): Promise<string> {
		const r = rig({ movesOn: () => [{ name: "mv-1", kept }] });
		const row = seed(r);
		r.box.up = online;
		await r.service.start();
		if (online) await until(() => linkOf(r, row.id) === "online", "online");
		let said = "";
		for (const forget of [false, true])
			await r.service.remove(row.id, { forget }).catch((error: unknown) => {
				expect(error).toMatchObject({ code: "CONFLICT" });
				said = (error as Error).message.replaceAll(row.name, "box 2");
			});
		expect(r.store.get(row.id)).toBeDefined();
		return said;
	}
	const NAMES =
		"The move of mv-1 names box 2: an original is kept there or a move is not finished.";

	test("is refused while a kept original names a box that is online, and says where the way out is", async () => {
		expect(await refusal(true)).toBe(
			`${NAMES} First go back or delete the original of mv-1`,
		);
	});

	test("a move that is not finished can neither go back nor lose its original: Home and its button are named", async () => {
		expect(await refusal(true, false)).toBe(
			`${NAMES} First let the move of mv-1 finish (Home says what it waits for, and "Settle this move" there ends it when neod cannot)`,
		);
	});

	test("a box that is away: no way that needs it is offered as if it worked now", async () => {
		expect(await refusal(false)).toBe(
			`${NAMES} box 2 cannot be removed while this is open. It is not connected. If box 2 is gone for good, use "Settle this move" on Home; for a finished move it is offered once the box has been away for a day`,
		);
	});

	test("is refused while machines are listed on the box, unless they are forgotten", async () => {
		const r = rig({ machinesOn: () => 2 });
		const row = seed(r);
		r.box.up = false;
		await r.service.start();
		await expect(
			r.service.remove(row.id, { forget: false }),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("2 machines"),
		});
		expect(r.store.get(row.id)).toBeDefined();
		await r.service.remove(row.id, { forget: true });
		expect(r.store.get(row.id)).toBeUndefined();
	});

	/** The apps neod keeps on the box, and whether a job of one of them works there. */
	function appsOn(on: number) {
		const state = {
			busy: false,
			forgotten: [] as string[],
			away: [] as boolean[],
		};
		return {
			state,
			apps: {
				on: () => on,
				busy: (_id: string, away: boolean) => {
					state.away.push(away);
					return state.busy;
				},
				forget: async (id: string) => {
					state.forgotten.push(id);
				},
			},
		};
	}

	test("is refused while apps run on the box, unless they are forgotten", async () => {
		const { apps, state } = appsOn(2);
		const r = rig({ apps, machinesOn: () => 1 });
		const row = seed(r);
		r.box.up = false;
		await r.service.start();
		await expect(
			r.service.remove(row.id, { forget: false }),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message:
				"neod still lists 1 machine and 2 apps on box-2. Remove them first, or choose to forget them",
		});
		expect(r.store.get(row.id)).toBeDefined();
		expect(state.forgotten).toEqual([]);
		await r.service.remove(row.id, { forget: true });
		expect(state.forgotten).toEqual([row.id]);
		expect(r.store.get(row.id)).toBeUndefined();
	});

	test("is refused while a job of an app works there, whatever else is chosen", async () => {
		const { apps, state } = appsOn(1);
		state.busy = true;
		const r = rig({ apps });
		const row = seed(r);
		await r.service.start();
		await until(() => linkOf(r, row.id) === "online", "online");
		for (const forget of [false, true])
			await expect(r.service.remove(row.id, { forget })).rejects.toMatchObject({
				code: "CONFLICT",
				message:
					"An app on box-2 is being deployed or changed. Wait for it to finish, or cancel it, then remove box-2",
			});
		// the box answers: a cancelled job still counts, it settles from the box's word
		expect(state.away).toEqual([false, false]);
		expect(r.box.helperCalls).toEqual([]);
		expect(state.forgotten).toEqual([]);
		expect(r.store.get(row.id)).toBeDefined();
	});

	test.each([
		["backup", "is being backed up"],
		["restore", "is being restored"],
		["move", "is being moved"],
	] as const)(
		"is refused while a job works on a machine there (%s), whatever else is chosen",
		async (work, words) => {
			const r = rig({ machineWork: () => work });
			const row = seed(r);
			await r.service.start();
			await until(() => linkOf(r, row.id) === "online", "online");
			for (const forget of [false, true])
				await expect(
					r.service.remove(row.id, { forget }),
				).rejects.toMatchObject({
					code: "CONFLICT",
					message: `A machine on box-2 ${words}. Wait for it to finish, or cancel it, then remove box-2`,
				});
			expect(r.box.helperCalls).toEqual([]);
			expect(r.store.get(row.id)).toBeDefined();
		},
	);

	test("a scan of its disks does not hold the removal back", async () => {
		const r = rig({ machineWork: () => "scan" });
		const row = seed(r);
		await r.service.start();
		await until(() => linkOf(r, row.id) === "online", "online");
		await r.service.remove(row.id, { forget: false });
		expect(r.store.get(row.id)).toBeUndefined();
	});

	test("a box that does not let go keeps the apps too", async () => {
		const { apps, state } = appsOn(1);
		const r = rig({ apps });
		const row = seed(r);
		await r.service.start();
		await until(() => linkOf(r, row.id) === "online", "online");
		r.box.helperFails = true;
		await expect(
			r.service.remove(row.id, { forget: true }),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(state.forgotten).toEqual([]);
	});

	test("this server and an unknown box cannot be removed", async () => {
		const r = rig();
		await expect(
			r.service.remove("local", { forget: false }),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			r.service.remove("box-000000ff", { forget: false }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});
});

describe("reboot, switch off, wake", () => {
	test("reboot goes through the helper operation and raises nothing for 10 minutes", async () => {
		const r = rig();
		const row = seed(r);
		await r.service.start();
		await until(() => linkOf(r, row.id) === "online", "online");
		await r.service.reboot(row.id);
		expect(r.box.helperCalls).toEqual(["system.reboot"]);
		r.box.up = false;
		r.box.dropAll();
		await until(() => linkOf(r, row.id) !== "online", "away");
		r.advance(PLANNED_OFFLINE_MS - 1000);
		expect(r.service.attention()).toEqual([]);
		r.advance(2000);
		expect(r.service.attention()).toHaveLength(1);
	});

	test("a box that was expected back and is back clears the planned time", async () => {
		const r = rig();
		const row = seed(r);
		await r.service.start();
		await until(() => linkOf(r, row.id) === "online", "online");
		await r.service.reboot(row.id);
		r.box.up = false;
		r.box.dropAll();
		await until(() => linkOf(r, row.id) !== "online", "away");
		r.box.up = true;
		await until(() => linkOf(r, row.id) === "online", "back");
		// it goes away again later by itself: that is not planned any more
		r.box.up = false;
		r.box.dropAll();
		await until(() => linkOf(r, row.id) !== "online", "away again");
		r.advance(OFFLINE_ATTENTION_MS + 1000);
		expect(r.service.attention()).toHaveLength(1);
	});

	test("switch off goes through system.poweroff", async () => {
		const r = rig();
		const row = seed(r);
		await r.service.start();
		await until(() => linkOf(r, row.id) === "online", "online");
		await r.service.shutdown(row.id);
		expect(r.box.helperCalls).toEqual(["system.poweroff"]);
	});

	test("reboot and switch off of a box that is away fail as offline, and plan nothing", async () => {
		const r = rig();
		const row = seed(r);
		r.box.up = false;
		await r.service.start();
		await until(() => linkOf(r, row.id) === "offline", "offline");
		await expect(r.service.reboot(row.id)).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		await expect(r.service.shutdown(row.id)).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		r.advance(OFFLINE_ATTENTION_MS + 1000);
		expect(r.service.attention()).toHaveLength(1);
	});

	test("wake sends the magic packet for the stored MAC and expects the box", async () => {
		const r = rig();
		const row = seed(r, "box-0000000a", { mac: "02:00:00:00:00:20" });
		r.box.up = false;
		await r.service.start();
		await until(() => linkOf(r, row.id) === "offline", "offline");
		await r.service.wake(row.id);
		expect(r.woken).toEqual([["02:00:00:00:00:20", "box-2"]]);
		r.advance(OFFLINE_ATTENTION_MS + 1000);
		expect(r.service.attention()).toEqual([]);
	});

	test("wake is refused for a box that is on, and for one without a MAC", async () => {
		const r = rig();
		const on = seed(r, "box-0000000a", { mac: "02:00:00:00:00:20" });
		await r.service.start();
		await until(() => linkOf(r, on.id) === "online", "online");
		await expect(r.service.wake(on.id)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		const r2 = rig();
		const row = seed(r2);
		await expect(r2.service.wake(row.id)).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		expect(r2.woken).toEqual([]);
	});
});

describe("secrets", () => {
	test("the private keys of a box are in neither a list nor an error", async () => {
		const r = rig({ admitTimeoutMs: 100 });
		const row = seed(r);
		const key = r.secrets.get(controlKeyName(row.id))?.reveal() ?? "";
		const body = key.split("\n")[1] ?? "";
		r.box.up = false;
		r.box.failure = `Permission denied (publickey). ${"x"}`;
		await r.service.start();
		await until(() => linkOf(r, row.id) !== "online", "away");
		expect(JSON.stringify(r.service.list())).not.toContain(body);
		expect(JSON.stringify(r.service.attention())).not.toContain(body);
		expect(body.length).toBeGreaterThan(20);
	});
});

describe("the terminal of a box", () => {
	const online = async (r: ReturnType<typeof rig>, row: StoredBox) => {
		await r.service.start();
		await until(() => linkOf(r, row.id) === "online", "online");
		return row.id;
	};

	test("the boxes that can be opened as terminals say their address, pin and link", async () => {
		const r = rig();
		const row = seed(r);
		await online(r, row);
		expect(r.service.terminalBoxes()).toEqual([
			{
				id: row.id,
				name: "box-2",
				address: "192.168.1.20",
				port: 22,
				hostKey: HOST_KEY,
				enabled: true,
				link: "online",
			},
		]);
	});

	test("the login user is asked of the box, and a box that does not know it is unavailable", async () => {
		const r = rig();
		const row = seed(r);
		const id = await online(r, row);
		await expect(r.service.terminalLogin(id)).resolves.toBe("user");
		r.box.loginUser = null;
		r.service.dropLoginUsers();
		await expect(r.service.terminalLogin(id)).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
	});

	test("the login user of a box that is away is unavailable, not stale", async () => {
		const r = rig();
		const row = seed(r);
		const id = await online(r, row);
		await r.service.terminalLogin(id);
		r.box.up = false;
		r.box.dropAll();
		await until(() => linkOf(r, id) !== "online", "away");
		await expect(r.service.terminalLogin(id)).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
	});

	test("off: the box is asked to move the key line, box 1 stops at once and open terminals end", async () => {
		const r = rig();
		const row = seed(r);
		const id = await online(r, row);
		const ended: string[] = [];
		r.service.onTerminalOff((box, why) => ended.push(`${box} ${why}`));
		await expect(r.service.setTerminal(id, false)).resolves.toEqual({
			applied: true,
		});
		expect(r.box.helperCalls).toEqual(["box.terminal.set"]);
		expect(r.box.helperArgs).toEqual([{ enabled: false }]);
		expect(r.store.get(id)?.terminalEnabled).toBe(false);
		expect(r.service.list().find((b) => b.id === id)?.terminalEnabled).toBe(
			false,
		);
		expect(ended).toEqual([`${id} off`]);
		// control keeps working
		expect(linkOf(r, id)).toBe("online");
	});

	test("on: the box puts the line back first, then box 1 opens terminals again", async () => {
		const r = rig();
		const row = seed(r, "box-0000000a", { terminalEnabled: false });
		const id = await online(r, row);
		const ended: string[] = [];
		r.service.onTerminalOff((box, why) => ended.push(`${box} ${why}`));
		await expect(r.service.setTerminal(id, true)).resolves.toEqual({
			applied: true,
		});
		expect(r.box.helperArgs).toContainEqual({ enabled: true });
		expect(r.store.get(id)?.terminalEnabled).toBe(true);
		expect(ended).toEqual([]);
	});

	test("on does not happen when the box does not do it, and says so", async () => {
		const r = rig();
		const row = seed(r, "box-0000000a", { terminalEnabled: false });
		const id = await online(r, row);
		r.box.helperFails = true;
		await expect(r.service.setTerminal(id, true)).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		expect(r.store.get(id)?.terminalEnabled).toBe(false);
	});

	test("on needs the box to answer", async () => {
		const r = rig();
		const row = seed(r, "box-0000000a", { terminalEnabled: false });
		r.box.up = false;
		await r.service.start();
		await expect(r.service.setTerminal(row.id, true)).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		expect(r.store.get(row.id)?.terminalEnabled).toBe(false);
	});

	test("off holds even when the box does not do it: box 1 stops and says the box was not asked", async () => {
		const r = rig();
		const row = seed(r);
		const id = await online(r, row);
		r.box.helperFails = true;
		const ended: string[] = [];
		r.service.onTerminalOff((box, why) => ended.push(`${box} ${why}`));
		await expect(r.service.setTerminal(id, false)).resolves.toEqual({
			applied: false,
		});
		expect(r.store.get(id)?.terminalEnabled).toBe(false);
		expect(ended).toEqual([`${id} off`]);
	});

	test("a box that was away when it was switched off gets the order when it is back", async () => {
		const r = rig();
		const row = seed(r);
		r.box.up = false;
		await r.service.start();
		await until(() => linkOf(r, row.id) !== "online", "away");
		await expect(r.service.setTerminal(row.id, false)).resolves.toEqual({
			applied: false,
		});
		expect(r.box.helperCalls).toEqual([]);
		r.box.up = true;
		await until(() => linkOf(r, row.id) === "online", "back");
		await until(() => r.box.helperCalls.length > 0, "the order");
		expect(r.box.helperCalls).toEqual(["box.terminal.set"]);
		expect(r.box.helperArgs).toEqual([{ enabled: false }]);
	});

	test("an on and an off at the same time reach the box one after the other, and the last word of the owner stands", async () => {
		const r = rig();
		const row = seed(r, "box-0000000a", { terminalEnabled: false });
		const id = await online(r, row);
		r.box.helperCalls.length = 0;
		r.box.helperArgs.length = 0;
		let open = () => {};
		r.box.helperGate = new Promise<void>((resolve) => {
			open = resolve;
		});
		const on = r.service.setTerminal(id, true);
		const onSettled = on.then(
			() => "ok",
			() => "refused",
		);
		await until(() => r.box.helperActive === 1, "the on order");
		// the owner switches off while the box is still busy with "on"
		const off = r.service.setTerminal(id, false);
		// off is certain on box 1's side at once, before the box answers anything
		expect(r.store.get(id)?.terminalEnabled).toBe(false);
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(r.box.helperArgs).toEqual([{ enabled: true }]);
		open();
		await expect(off).resolves.toEqual({ applied: true });
		await onSettled;
		expect(r.box.helperMostActive).toBe(1);
		expect(r.box.helperArgs).toEqual([{ enabled: true }, { enabled: false }]);
		// the finished "on" must not turn the switch back on over the owner's "off"
		expect(r.store.get(id)?.terminalEnabled).toBe(false);
	});

	test("the order a connect repeats waits for a switch on that is under way and then finds the box on: it sends nothing", async () => {
		const r = rig();
		const row = seed(r, "box-0000000a", { terminalEnabled: false });
		const id = await online(r, row);
		r.box.helperCalls.length = 0;
		r.box.helperArgs.length = 0;
		let open = () => {};
		r.box.helperGate = new Promise<void>((resolve) => {
			open = resolve;
		});
		const on = r.service.setTerminal(id, true);
		await until(() => r.box.helperActive === 1, "the on order");
		// what the connect handler runs when the box is online (the store still says off)
		const enforce = (
			r.service as unknown as { enforceTerminal(id: string): Promise<void> }
		).enforceTerminal(id);
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(r.box.helperArgs).toEqual([{ enabled: true }]);
		open();
		await Promise.all([on, enforce]);
		expect(r.box.helperMostActive).toBe(1);
		expect(r.box.helperArgs).toEqual([{ enabled: true }]);
		expect(r.store.get(id)?.terminalEnabled).toBe(true);
	});

	test("a box whose terminal is on gets no order at connect", async () => {
		const r = rig();
		const row = seed(r);
		await online(r, row);
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(r.box.helperCalls).toEqual([]);
	});

	test("removing a box ends its terminals", async () => {
		const r = rig();
		const row = seed(r);
		const id = await online(r, row);
		const ended: string[] = [];
		r.service.onTerminalOff((box, why) => ended.push(`${box} ${why}`));
		await r.service.remove(id, { forget: false });
		expect(ended).toEqual([`${id} removed`]);
	});

	test("an unknown box and the box itself are refused", async () => {
		const r = rig();
		await expect(
			r.service.setTerminal("box-ffffffff", false),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(r.service.setTerminal("local", false)).rejects.toMatchObject({
			code: "INVALID",
		});
	});
});
