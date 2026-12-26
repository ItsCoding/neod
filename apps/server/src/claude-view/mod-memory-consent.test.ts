// A Yes covers what happens from the moment it was given. The mod runs here against the real device routes, so the two sides are
// held together: what the owner does in the app, what the computer then sends. Made-up conversations only.

import type { MemoryRow } from "@neo/shared";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createTokenService } from "../api-tokens/service.js";
import { memoryAnswer, memoryDevice, memorySession } from "../db/schema.js";
import { makeStorage, type StorageHarness } from "../memory/test-support.js";
import { createMemory, registerMemory } from "../memory/wiring.js";
import {
	append,
	type Computer,
	claudeCode,
	computer,
	DIR,
	Neod,
	OLDER,
	OPTIONS,
	ROOT,
	SESSION,
	settle,
	write,
} from "./mod-memory-harness.js";

const CURRENT = `${DIR}/${SESSION}.jsonl`;
const DAY = 86_400_000;

let h: StorageHarness;
let app: FastifyInstance;
let memory: ReturnType<typeof createMemory>;
let pc: Computer;
let neod: RealNeod;
let options: Record<string, unknown>;
/** How far neod's clock is ahead of the computer's. */
let ahead: number;
let serial: number;

/** Requests the routes are still working on: they write real files. */
const inFlight = new Set<PromiseLike<unknown>>();

/** Until nothing is under way on either side. */
async function idle() {
	for (;;) {
		await settle();
		if (inFlight.size === 0) return;
		await Promise.allSettled([...inFlight]);
	}
}

/** Time goes by, as `pass` of the harness, waiting for the routes too. */
async function after(ms: number) {
	const end = pc.now + ms;
	for (;;) {
		await idle();
		const due = pc.timers
			.filter((t) => !t.cancelled && t.at <= end)
			.sort((a, b) => a.at - b.at)[0];
		if (!due) break;
		due.cancelled = true;
		pc.now = Math.max(pc.now, due.at);
		due.fn();
	}
	pc.now = Math.max(pc.now, end);
}

/** The computer's requests, answered by the real routes. */
class RealNeod extends Neod {
	override async fetch(url: string, init: Record<string, unknown>) {
		const body = init.body as string;
		if (this.away) throw new Error("getaddrinfo ENOTFOUND neo-host");
		const headers = init.headers as Record<string, string>;
		this.sent.push({ url, headers, init, body });
		if (url.endsWith("/rows")) await this.onRows?.();
		const asked = app.inject({
			method: "POST",
			url: new URL(url).pathname,
			headers: { ...headers, "x-neo-listener": "internal" },
			payload: body,
		});
		inFlight.add(asked);
		const res = await asked.finally(() => inFlight.delete(asked));
		return {
			status: res.statusCode,
			ok: res.statusCode < 300,
			text: res.body,
		};
	}
}

beforeEach(async () => {
	h = await makeStorage();
	pc = computer();
	ahead = 0;
	serial = 0;
	app = Fastify();
	memory = createMemory({
		db: h.db,
		secrets: h.secrets,
		tokens: createTokenService(h.db, () => pc.now + ahead),
		clock: () => pc.now + ahead,
		dir: h.disk,
		nas: h.nas,
		hostname: () => "neo-host",
	});
	registerMemory(app, memory, {
		originAllowed: () => false,
		clientIp: () => "100.64.0.1",
	});
	await app.ready();
	neod = new RealNeod();
	const { code } = memory.devices.invite();
	const res = await app.inject({
		method: "POST",
		url: "/api/memory/device/connect",
		headers: {
			"x-neo-listener": "internal",
			"content-type": "application/json",
		},
		payload: JSON.stringify({
			v: 1,
			code,
			name: "laptop",
			platform: "linux",
		}),
	});
	options = { ...OPTIONS, memory_token: res.json().token };
});

afterEach(async () => {
	await app.close();
	await h.cleanup();
});

const line = (text: string, at: number, session = SESSION) =>
	`${JSON.stringify({
		type: "user",
		uuid: `bbbbbbbb-0000-4000-8000-${String(++serial).padStart(12, "0")}`,
		timestamp: new Date(at).toISOString(),
		cwd: ROOT,
		sessionId: session,
		isSidechain: false,
		origin: { kind: "human" },
		promptSource: "typed",
		message: { role: "user", content: text },
	})}\n`;

/** The person types something now; a second passes. */
function says(text: string) {
	append(pc, CURRENT, line(text, pc.now));
	pc.now += 1_000;
}

const sent = () => neod.bytes();
const device = () => h.db.select().from(memoryDevice).all()[0]?.id as string;
const entry = () => h.db.select().from(memoryAnswer).all()[0];
const project = () => entry()?.projectId as string;

/** The owner answers in the app; a second passes. */
function inApp(answer: "yes" | "facts" | "no") {
	memory.projects.answerInApp(project(), device(), answer);
	pc.now += 1_000;
}
function block(blocked: boolean) {
	memory.projects.block(project(), blocked);
	pc.now += 1_000;
}

async function stored(): Promise<string[]> {
	const rows: MemoryRow[] = [];
	for (const session of h.db.select().from(memorySession).all())
		rows.push(...(await memory.raw.read(session, 1, 500)));
	return rows.map((r) => r.text);
}

/** A session in a folder with one older session, answered Yes; with `older`, "send the older sessions too". */
async function yes(older: boolean) {
	write(pc, CURRENT, "");
	write(
		pc,
		`${DIR}/${OLDER}.jsonl`,
		line("OLD-SESSION", pc.now - 5 * DAY, OLDER),
		pc.now - 5 * DAY,
	);
	pc.replies = [
		"Yes",
		older ? "Yes, send this session" : "No, only from now on",
	];
	const claude = claudeCode(pc, neod, options);
	await claude.start();
	await idle();
	await after(120_000);
	says("BEFORE");
	await claude.turn();
	await after(5_000);
	await after(5_000);
	expect(sent()).toContain("BEFORE");
	return claude;
}

/** A turn later, in a new Claude Code if `claude` is not given. */
async function goOn(claude?: ReturnType<typeof claudeCode>) {
	const now = claude ?? claudeCode(pc, neod, options);
	if (!claude) await now.start();
	await idle();
	says("AFTER");
	await now.turn();
	await after(120_000);
}

async function onlyFromTheNewYes() {
	expect(sent()).not.toContain("DURING");
	expect(sent()).toContain("AFTER");
	expect(await stored()).not.toContain("DURING");
	expect(await stored()).toContain("AFTER");
}

for (const older of [true, false]) {
	describe(`what was written while there was no Yes stays here (older sessions ${older ? "wanted" : "not wanted"} before)`, () => {
		test("No in the app, then Yes in the app", async () => {
			const claude = await yes(older);
			inApp("no");
			says("DURING");
			await claude.turn();
			await after(5_000);
			says("DURING-TOO");
			inApp("yes");
			await goOn(claude);
			await onlyFromTheNewYes();
		});

		test("Only facts in the app, then Yes in the app", async () => {
			const claude = await yes(older);
			inApp("facts");
			says("DURING");
			await claude.turn();
			await after(5_000);
			inApp("yes");
			await goOn(claude);
			await onlyFromTheNewYes();
		});

		test("No on all computers, then taken back", async () => {
			const claude = await yes(older);
			block(true);
			says("DURING");
			await claude.turn();
			await after(5_000);
			block(false);
			await goOn(claude);
			await onlyFromTheNewYes();
		});

		test("No on all computers and back while the computer did not hear of it", async () => {
			await yes(older);
			block(true);
			says("DURING");
			block(false);
			await goOn();
			await onlyFromTheNewYes();
		});

		test("No on the computer, later Yes in the app", async () => {
			const claude = await yes(older);
			pc.replies = ["No"];
			await claude.command();
			await idle();
			says("DURING");
			await claude.turn();
			await after(5_000);
			inApp("yes");
			await goOn(claude);
			await onlyFromTheNewYes();
		});

		test("No and Yes in the app between two requests of the computer", async () => {
			await yes(older);
			inApp("no");
			says("DURING");
			inApp("yes");
			await goOn();
			await onlyFromTheNewYes();
		});

		test("the answer changed twice while the computer was off", async () => {
			await yes(older);
			// the computer is off: nothing is asked of neod for days
			inApp("no");
			says("DURING");
			inApp("yes");
			says("DURING-FIRST-YES-BUT-NOT-SINCE-THE-LAST");
			inApp("facts");
			says("DURING-AGAIN");
			pc.now += DAY;
			inApp("yes");
			pc.now += 2 * DAY;
			says("SINCE-THE-LAST-YES");
			await goOn();
			await onlyFromTheNewYes();
			// what was written since the Yes was given is covered, though the computer heard of it days later
			expect(sent()).toContain("SINCE-THE-LAST-YES");
		});
	});
}

describe("clocks that differ", () => {
	for (const skew of [400 * DAY, -400 * DAY])
		test(`neod ${skew > 0 ? "ahead" : "behind"}: the time of the new Yes is measured, not compared`, async () => {
			ahead = skew;
			await yes(true);
			inApp("no");
			says("DURING");
			inApp("yes");
			says("SINCE-THE-YES");
			await goOn();
			await onlyFromTheNewYes();
			expect(sent()).toContain("SINCE-THE-YES");
		});

	for (const when of ["before", "after"] as const)
		test(`a clock of neod that jumps ${when} the new Yes does not reach back into the No`, async () => {
			await yes(false);
			inApp("no");
			says("DURING");
			if (when === "before") ahead = 400 * DAY;
			inApp("yes");
			ahead = 400 * DAY;
			await goOn();
			says("LATER");
			await goOn();
			expect(sent()).not.toContain("DURING");
			expect(sent()).toContain("LATER");
		});
});

describe("the Yes itself", () => {
	test("what was written before the first answer stays here", async () => {
		write(pc, CURRENT, line("DURING", pc.now - 1_000));
		pc.replies = ["Yes"];
		const claude = claudeCode(pc, neod, options);
		await claude.start();
		await idle();
		await after(120_000);
		await goOn(claude);
		await onlyFromTheNewYes();
	});

	test("a waiting project answered in the app sends from that moment", async () => {
		write(pc, CURRENT, "");
		const claude = claudeCode(pc, neod, options);
		await claude.start();
		await idle();
		says("DURING");
		inApp("yes");
		await goOn(claude);
		await onlyFromTheNewYes();
	});

	test("older sessions are asked for again after a No, and the question says that the time in between is in it", async () => {
		const claude = await yes(true);
		inApp("no");
		says("DURING");
		await claude.turn();
		await after(5_000);
		inApp("yes");
		pc.replies = ["Yes, send this session"];
		await goOn();
		const question = pc.asked.at(-1)?.question ?? "";
		expect(question).toContain("Send the older sessions too?");
		expect(question).toContain("This is everything written before your Yes.");
		expect(question).toContain(
			"This includes what was written while you had said No.",
		);
		await after(300_000);
		expect(sent()).toContain("DURING");
	});

	test("neod takes no rows from a computer that has not heard of the Yes in force", async () => {
		await yes(true);
		// the answer goes to No and back after the computer has read it, before the rows arrive
		let once = true;
		neod.onRows = () => {
			if (!once) return;
			once = false;
			inApp("no");
			inApp("yes");
		};
		says("DURING");
		await goOn();
		await after(300_000);
		expect(await stored()).not.toContain("DURING");
		expect(await stored()).toContain("AFTER");
	});

	test("leaving Yes forgets on neod that older sessions were wanted", async () => {
		await yes(true);
		expect(entry()?.older).toBe(true);
		inApp("no");
		expect(entry()?.older).toBeNull();
		inApp("yes");
		expect(entry()?.older).toBeNull();
		block(true);
		block(false);
		expect(entry()?.older).toBeNull();
	});
});
