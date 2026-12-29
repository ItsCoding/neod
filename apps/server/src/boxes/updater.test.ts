import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BoxConnection } from "@neo/host";
import { afterEach, describe, expect, test } from "vitest";
import {
	BoxUpdater,
	type BoxUpdateStep,
	type MachineWork,
	type UpdateSource,
} from "./updater.js";
import {
	makeSource,
	RELEASE_NEW,
	RELEASE_OLD,
	UpdateBox,
} from "./updater-rig.js";

// The updater against a real agent (its release operations included) and a real BoxConnection, through in-memory streams: what box 1
// sends, in which order, what the box answers, and what the owner is told. The box's root helper is a fake that behaves like
// `neo.update.*` of a worker; the signature check itself is the helper's (see helper/neo-update.test.ts).

const ID = "box-0a1b2c3d";
const NAME = "box-2";

const live: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of live.splice(0).reverse()) await fn();
});

async function until<T>(
	what: string,
	fn: () => T | null | undefined | false,
	ms = 4000,
): Promise<T> {
	const end = Date.now() + ms;
	for (;;) {
		const value = fn();
		if (value) return value;
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

interface Rig {
	box: UpdateBox;
	conn: BoxConnection;
	updater: BoxUpdater;
	source: { value: UpdateSource | null; calls: number };
	steps: BoxUpdateStep[];
	changes: () => number;
	own: { running: boolean };
	apps: { busy: boolean };
	machine: { work: MachineWork | null };
	sourceDir: string;
	/** Starts the connection and the way the service uses the updater: every change of the link is a check. */
	connect(): Promise<void>;
}

function rig(
	o: {
		boxRelease?: string;
		release?: string;
		waitMs?: number;
		sourceWaitMs?: number;
		source?: UpdateSource | null;
		installed?: string[];
		now?: () => number;
	} = {},
): Rig {
	const box = new UpdateBox();
	/** Whether this server's own update is still going on (the build it keeps is not there yet). */
	const own = { running: false };
	/** Whether a job of an app works on the box. */
	const apps = { busy: false };
	/** What runs on a machine of the box. */
	const machine = { work: null as MachineWork | null };
	if (o.boxRelease) box.release = o.boxRelease;
	for (const name of o.installed ?? []) box.install(name);
	const sourceDir = mkdtempSync(join(tmpdir(), "neo-update-source-"));
	const release = o.release ?? RELEASE_NEW;
	const source = {
		value: o.source === undefined ? makeSource(sourceDir, release) : o.source,
		calls: 0,
	};
	const conn = new BoxConnection({
		name: NAME,
		release,
		transport: box.transport(),
		timing: { reconnectMs: [10], pingIntervalMs: 10_000, helloTimeoutMs: 2000 },
	});
	const steps: BoxUpdateStep[] = [];
	let count = 0;
	const updater: BoxUpdater = new BoxUpdater({
		release,
		connection: (id) => (id === ID ? conn : null),
		name: () => NAME,
		source: async () => {
			source.calls += 1;
			return source.value;
		},
		onChange: () => {
			count += 1;
			const step = updater.state(ID).step;
			if (steps.at(-1) !== step) steps.push(step);
		},
		ownUpdateRunning: async () => own.running,
		appsBusy: () => apps.busy,
		machineWork: () => machine.work,
		sourceWaitMs: o.sourceWaitMs ?? 300,
		waitMs: o.waitMs ?? 3000,
		pollMs: 10,
		...(o.now ? { now: o.now } : {}),
	});
	live.push(async () => {
		await updater.stop();
		await conn.stop();
		box.dispose();
		rmSync(sourceDir, { recursive: true, force: true });
	});
	conn.onState(() => updater.check(ID));
	return {
		box,
		conn,
		updater,
		source,
		steps,
		changes: () => count,
		own,
		apps,
		machine,
		sourceDir,
		async connect() {
			conn.start();
			await until("the box to be there", () =>
				["online", "mismatch"].includes(conn.state.link),
			);
		},
	};
}

describe("on every connect the two releases are compared", () => {
	test("equal: nothing is sent, nothing is asked, and the box is current", async () => {
		const r = rig({ boxRelease: RELEASE_NEW });
		await r.connect();
		expect(r.conn.state.link).toBe("online");
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(r.updater.state(ID)).toEqual({ step: "current", message: null });
		expect(r.source.calls).toBe(0);
		expect(r.box.helperCalls).toEqual([]);
		// the control session only: no status call, no second session
		expect(r.box.opened).toBe(1);
	});

	test("the box is older: it is sent the signed build, the root helper stages and applies it, and box 1 waits for the right release", async () => {
		const r = rig();
		await r.connect();
		expect(r.conn.state).toMatchObject({
			link: "mismatch",
			release: RELEASE_OLD,
		});
		await until("the update to end", () => r.steps.includes("current"));
		expect(r.steps).toEqual(["sending", "installing", "waiting", "current"]);
		// the helper was asked to check and stage, then to start the installer: nothing else, in that order
		expect(r.box.helperCalls.map((c) => c.op)).toEqual([
			"neo.update.stage",
			"neo.update.apply",
		]);
		// the very bytes, and the very manifest and signature, that box 1 holds
		const sent = r.source.value as UpdateSource;
		expect(r.box.stagedWith?.tarball.length).toBe(sent.bytes);
		expect(
			r.box.stagedWith?.tarball.equals(Buffer.alloc(sent.bytes, "n")),
		).toBe(true);
		expect(r.box.stagedWith?.manifest).toBe(sent.manifest);
		expect(r.box.stagedWith?.signature).toBe(sent.signature);
		// the session that said the old release is replaced by one that says the new one
		await until(
			"the link to be online again",
			() => r.conn.state.link === "online",
		);
		expect(r.conn.state.release).toBe(RELEASE_NEW);
		expect(r.updater.state(ID)).toEqual({ step: "current", message: null });
		expect(r.updater.attention()).toEqual([]);
		// nothing of the update stays in the folder of the service user
		expect(r.box.pendingFiles()).toBe(false);
	});

	test("the box is newer because this server went back, and still has this release: it goes back too, with no build sent", async () => {
		const r = rig({
			boxRelease: "0.3.0-newer0003",
			installed: [RELEASE_OLD, RELEASE_NEW, "0.3.0-newer0003"],
		});
		await r.connect();
		await until("the rollback to end", () => r.steps.includes("current"));
		expect(r.box.helperCalls).toEqual([
			{
				op: "neo.update.rollback",
				args: { release: RELEASE_NEW, restoreDatabase: false },
			},
		]);
		expect(r.source.calls).toBe(0);
		expect(r.box.release).toBe(RELEASE_NEW);
		await until(
			"the link to be online again",
			() => r.conn.state.link === "online",
		);
	});

	test("the box is newer and does not have this release any more: nothing is rolled back and nothing is sent, and the owner is told", async () => {
		const r = rig({
			boxRelease: "0.3.0-newer0003",
			installed: [RELEASE_OLD, "0.3.0-newer0003"],
		});
		await r.connect();
		await until("the failure", () => r.updater.state(ID).step === "failed");
		expect(r.updater.state(ID).message).toContain(
			"runs a newer release (0.3.0-newer0003) than this server (0.2.0-new0002)",
		);
		expect(r.box.helperCalls).toEqual([]);
		expect(r.source.calls).toBe(0);
	});

	test("an older box that still has the folder of this release from a failed run is sent the build, not rolled forward to a folder nobody checked", async () => {
		const r = rig({ installed: [RELEASE_OLD, RELEASE_NEW] });
		await r.connect();
		await until("the update to end", () => r.steps.includes("current"));
		expect(r.box.helperCalls.map((c) => c.op)).toEqual([
			"neo.update.stage",
			"neo.update.apply",
		]);
	});

	test("a box that is off while box 1 is updated gets the update when it comes back", async () => {
		const r = rig();
		r.box.up = false;
		r.conn.start();
		await until("the box to be offline", () => r.conn.state.link === "offline");
		await new Promise((resolve) => setTimeout(resolve, 40));
		expect(r.steps).toEqual([]);
		expect(r.updater.state(ID).step).toBe("current");
		r.box.up = true;
		await until("the update to end", () => r.steps.includes("current"));
		expect(r.box.release).toBe(RELEASE_NEW);
	});
});

describe("when the update does not work", () => {
	const failed = async (r: Rig): Promise<string> => {
		await r.connect();
		await until("the failure", () => r.updater.state(ID).step === "failed");
		return r.updater.state(ID).message ?? "";
	};

	test("a build that does not hash to its manifest's checksum is refused by the box before the root helper is asked", async () => {
		const r = rig();
		(r.source.value as UpdateSource).sha256 = "0".repeat(64);
		const message = await failed(r);
		expect(message).toBe(`${NAME}: The release did not arrive intact`);
		expect(r.box.helperCalls).toEqual([]);
		expect(r.box.pendingFiles()).toBe(false);
		expect(r.updater.attention()).toEqual([
			{
				id: `box-update:${ID}`,
				level: "error",
				title: `${NAME} could not be updated`,
				detail: expect.stringContaining("Try again"),
				href: "/settings/boxes",
			},
		]);
	});

	test("a full disk is said before a byte is sent", async () => {
		const r = rig();
		r.box.free = 1024 * 1024;
		const message = await failed(r);
		expect(message).toBe(
			`${NAME}: There is not enough free disk space for the release`,
		);
		expect(r.box.helperCalls).toEqual([]);
	});

	test("the root helper refuses the build (signature, version, room): its words are the owner's, and nothing is started", async () => {
		const r = rig();
		r.box.end = "refused";
		const message = await failed(r);
		expect(message).toBe(`${NAME}: The signature does not match the manifest`);
		expect(r.box.helperCalls.map((c) => c.op)).toEqual(["neo.update.stage"]);
		expect(r.box.pendingFiles()).toBe(false);
	});

	test("an installer that fails leaves the box on its old release, and says why", async () => {
		const r = rig();
		r.box.end = "fails";
		const message = await failed(r);
		expect(message).toContain(
			`${NAME} could not install release ${RELEASE_NEW}: The installer failed (exit code 1)`,
		);
		expect(r.box.release).toBe(RELEASE_OLD);
		expect(r.conn.state.link).toBe("mismatch");
	});

	test("a release that did not stay up is undone by the box, and the owner is told it runs the old one again", async () => {
		const r = rig();
		r.box.end = "rolls-back";
		const message = await failed(r);
		expect(message).toContain("the agent did not answer with the new release");
		expect(message).toContain("running its old release again");
	});

	test("a box that does not come back with the release within the time is failed, once", async () => {
		const r = rig({ waitMs: 150 });
		r.box.end = "never-returns";
		const message = await failed(r);
		expect(message).toMatch(
			new RegExp(
				`${NAME} did not come back with release ${RELEASE_NEW} within \\d+ seconds?`,
			),
		);
		expect(r.box.release).toBe(RELEASE_OLD);
	});

	test("the wait is 15 minutes", async () => {
		const { UPDATE_WAIT_MS } = await import("./updater.js");
		expect(UPDATE_WAIT_MS).toBe(15 * 60_000);
	});

	test("a server with no signed copy of its own release says what to do, and sends nothing", async () => {
		const r = rig({ source: null });
		const message = await failed(r);
		expect(message).toContain("has no signed copy of its own release");
		expect(message).toContain("Update this server once in Settings > Updates");
		expect(r.box.helperCalls).toEqual([]);
	});

	test("a server that has just been updated itself waits for the signed build the installer keeps after its health check, instead of finding none", async () => {
		const r = rig({ source: null, sourceWaitMs: 5000 });
		const good = makeSource(r.sourceDir, RELEASE_NEW);
		r.own.running = true;
		await r.connect();
		await until("waiting for the own update", () => r.source.calls >= 2);
		expect(r.updater.state(ID)).toMatchObject({ step: "sending" });
		expect(r.updater.state(ID).message).toContain("finish updating itself");
		// the installer is done: the build is kept, and box 1 sends it
		r.source.value = good;
		r.own.running = false;
		await until("the update to end", () => r.steps.includes("current"));
		expect(r.box.release).toBe(RELEASE_NEW);
	});

	test("it does not wait forever, and not at all when no update of this server is running", async () => {
		const waiting = rig({ source: null, sourceWaitMs: 60 });
		waiting.own.running = true;
		await waiting.connect();
		await until(
			"the failure",
			() => waiting.updater.state(ID).step === "failed",
		);
		expect(waiting.updater.state(ID).message).toContain(
			"has no signed copy of its own release",
		);
		const idle = rig({ source: null });
		await idle.connect();
		await until("the failure", () => idle.updater.state(ID).step === "failed");
		expect(idle.source.calls).toBe(1);
	});

	test("a copy of another release is not sent as this one", async () => {
		const r = rig();
		r.source.value = makeSource(r.sourceDir, "0.9.9-other0009");
		const message = await failed(r);
		expect(message).toContain("has no signed copy of its own release");
	});

	test("one automatic attempt per release: a new connection does not try again, and the owner's retry does", async () => {
		const r = rig();
		const good = r.source.value as UpdateSource;
		r.source.value = { ...good, sha256: "0".repeat(64) };
		await failed(r);
		expect(r.source.calls).toBe(1);
		// the link goes down and comes back: the same release was tried already
		const sessions = r.box.opened;
		r.conn.reconnect();
		await until("a new session", () => r.box.opened > sessions);
		await until("the link", () =>
			["online", "mismatch"].includes(r.conn.state.link),
		);
		await new Promise((resolve) => setTimeout(resolve, 60));
		expect(r.source.calls).toBe(1);
		expect(r.updater.state(ID).step).toBe("failed");
		// "Try again"
		r.source.value = good;
		r.updater.retry(ID);
		await until(
			"the update to end",
			() => r.updater.state(ID).step === "current",
		);
		expect(r.source.calls).toBe(2);
		expect(r.box.release).toBe(RELEASE_NEW);
		expect(r.updater.attention()).toEqual([]);
	});

	test("a retry is refused while an update is going on, for an offline box, and for a box that is current", async () => {
		const r = rig({ waitMs: 5000 });
		r.box.end = "never-returns";
		await r.connect();
		await until("waiting", () => r.updater.state(ID).step === "waiting");
		expect(() => r.updater.retry(ID)).toThrow(/is being updated already/);
		const done = rig({ boxRelease: RELEASE_NEW });
		await done.connect();
		expect(() => done.updater.retry(ID)).toThrow(/runs this release already/);
		const off = rig();
		expect(() => off.updater.retry(ID)).toThrow(/is offline/);
	});
});

describe("while the box runs another release", () => {
	test("the lists stay readable and an action is refused with '<name> is being updated'", async () => {
		const r = rig({ waitMs: 5000 });
		r.box.end = "never-returns";
		await r.connect();
		await until("waiting", () => r.updater.state(ID).step === "waiting");
		expect(r.updater.busy(ID)).toBe(true);
		expect(r.conn.state.link).toBe("mismatch");
		// reading still works: a core operation
		await expect(r.conn.request("box.info", {})).resolves.toMatchObject({
			hostName: NAME,
		});
		// an action does not
		await expect(
			r.conn.call("helper.call", { op: "system.reboot", args: {} }),
		).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: `${NAME} is being updated`,
		});
		// and so do the operations that keep the box on this release
		await expect(r.conn.call("release.status", {})).resolves.toMatchObject({
			release: RELEASE_OLD,
		});
	});

	test("the owner is not told the box is being updated when the update is over and failed, if the service says otherwise", async () => {
		const r = rig();
		r.box.end = "fails";
		const conn = new BoxConnection({
			name: NAME,
			release: RELEASE_NEW,
			transport: r.box.transport(),
			timing: { reconnectMs: [10] },
			mismatchMessage: () => `${NAME} could not be updated`,
		});
		live.push(() => conn.stop());
		conn.start();
		await until("mismatch", () => conn.state.link === "mismatch");
		await expect(
			conn.call("helper.call", { op: "system.reboot", args: {} }),
		).rejects.toMatchObject({ message: `${NAME} could not be updated` });
	});
});

describe("while a job of an app works on the box", () => {
	const applied = (r: Rig) =>
		r.box.helperCalls.map((c) => c.op).includes("neo.update.apply");
	const pause = () => new Promise((resolve) => setTimeout(resolve, 80));

	test("the release is not switched; it is when the unit has ended", async () => {
		const r = rig();
		r.apps.busy = true;
		await r.connect();
		await until("the waiting", () =>
			(r.updater.state(ID).message ?? "").startsWith("Waiting for a deploy"),
		);
		await pause();
		expect(applied(r)).toBe(false);
		expect(r.updater.busy(ID)).toBe(true);
		// not for long yet: nothing to tell the owner
		expect(r.updater.attention()).toEqual([]);
		r.apps.busy = false;
		await until("the update to end", () => r.steps.includes("current"));
		expect(r.box.release).toBe(RELEASE_NEW);
	});

	test.each([
		["backup", "machine's backup"],
		["restore", "machine's restore"],
		["move", "machine's move"],
		["scan", "scan of its disks"],
	] as const)(
		"a job there (%s) is waited for like a deploy, and the owner is told which",
		async (work, words) => {
			let now = 1_000_000;
			const r = rig({ now: () => now });
			r.machine.work = work;
			await r.connect();
			await until("the waiting", () =>
				(r.updater.state(ID).message ?? "").includes(words),
			);
			expect(r.updater.state(ID).message).toBe(
				`Waiting for a deploy or a ${words} on box-2 to finish`,
			);
			expect(applied(r)).toBe(false);
			now += 31 * 60_000;
			await until(
				"the word to the owner",
				() => r.updater.attention().length > 0,
			);
			expect(r.updater.attention()).toEqual([
				expect.objectContaining({
					title: `Update of box-2 waits for a ${words}`,
				}),
			]);
			r.machine.work = null;
			await until("the update to end", () => r.steps.includes("current"));
			expect(r.box.release).toBe(RELEASE_NEW);
		},
	);

	test("a going back waits too", async () => {
		const r = rig({
			boxRelease: "0.3.0-newer0003",
			installed: [RELEASE_OLD, RELEASE_NEW, "0.3.0-newer0003"],
		});
		r.apps.busy = true;
		await r.connect();
		await pause();
		expect(r.box.helperCalls).toEqual([]);
		r.apps.busy = false;
		await until("the rollback to end", () => r.steps.includes("current"));
		expect(r.box.release).toBe(RELEASE_NEW);
	});

	test("after half an hour the owner is told, and the update still waits", async () => {
		let now = 1_000_000;
		const r = rig({ now: () => now });
		r.apps.busy = true;
		await r.connect();
		await until("the waiting", () =>
			(r.updater.state(ID).message ?? "").startsWith("Waiting for a deploy"),
		);
		now += 29 * 60_000;
		await pause();
		expect(r.updater.attention()).toEqual([]);
		now += 2 * 60_000;
		await until(
			"the word to the owner",
			() => r.updater.attention().length > 0,
		);
		expect(r.updater.attention()).toEqual([
			expect.objectContaining({
				id: `box-update-waits:${ID}`,
				level: "warn",
				title: "Update of box-2 waits for a deploy",
			}),
		]);
		expect(applied(r)).toBe(false);
		r.apps.busy = false;
		await until("the update to end", () => r.steps.includes("current"));
		expect(r.updater.attention()).toEqual([]);
	});
});
