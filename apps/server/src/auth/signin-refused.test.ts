import { randomBytes } from "node:crypto";
import { APPROVAL_BUSY, APPROVAL_TOO_SOON } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { owner, signinFailure } from "../db/schema.js";
import { decrypt } from "../secrets/cipher.js";
import { createAuth } from "./sessions.js";
import { issueSetupToken } from "./setup-token.js";
import { totpAt } from "./totp.js";

// A sign-in of a browser neod does not know, with a right password and code, refused only because nothing new may wait just
// now: another browser does, or this address started to wait too often. What such a sign-in counts, and what it leaves.

const T0 = 1_800_000_000_000;
const STEP = 30_000;
const PASSWORD = "correct horse battery";
const IP = "10.0.0.1";
const WRONG = "Invalid credentials";
const BLOCKED = "Too many attempts, try again later";

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

async function setup(opts: { totp: boolean }) {
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	runMigrations(db);
	const key = randomBytes(32);
	const clock = { t: T0 };
	const auth = createAuth(db, { now: () => clock.t, dataKey: key });
	await auth.setupWithToken(issueSetupToken(db, clock.t), PASSWORD);
	let secret: Buffer | undefined;
	let recovery: string[] = [];
	if (opts.totp) {
		auth.totp.begin("host");
		secret = Buffer.from(
			decrypt(
				key,
				db.select().from(owner).get()?.totpPendingEnc as string,
				"owner-totp-pending",
			),
			"hex",
		);
		recovery = auth.totp.confirm(totpAt(secret, Math.floor(clock.t / STEP)));
		clock.t += STEP;
	}
	const from = { ip: IP, network: "lan" as const, secure: true };
	/** Another browser at this address starts to wait; returns how it gives the place up. */
	const hold = () => {
		const other = auth.devices.startApproval({
			deviceName: "Other",
			network: "lan",
			ip: IP,
			via: "button",
			devices: true,
			method: "password",
		});
		return () => auth.devices.withdraw(other.challenge, IP, "lan");
	};
	/** This address has started to wait as often as it may within this minute. */
	const spendTheMinute = () => {
		for (let i = 0; i < 5; i++) hold()();
	};
	/** What a call answered: the kind of the answer, or the words of the refusal. */
	const said = (call: () => unknown) =>
		Promise.resolve()
			.then(call)
			.then(
				(r) => (r as { answer: { kind: string } }).answer.kind,
				(e: Error) => e.message,
			);
	const password = (given = PASSWORD) =>
		said(() => auth.login({ ...from, password: given }));
	/** The password step, and the challenge it leaves for the code. */
	const challenge = async () => {
		const step = await auth.login({ ...from, password: PASSWORD });
		if (step.answer.kind !== "code") throw new Error(step.answer.kind);
		return step.answer.challenge;
	};
	const code = (on: string, given: string) =>
		said(() => auth.loginTotp({ ...from, challenge: on, code: given }));
	const appCode = () => totpAt(secret as Buffer, Math.floor(clock.t / STEP));
	/** What the account counts for browsers neod does not know on the home network. */
	const counted = () =>
		db
			.select()
			.from(signinFailure)
			.all()
			.find((row) => row.key === "network:lan")?.failures ?? 0;
	/** How many more wrong `tries` this address is let make before it is blocked. */
	const left = async (tries: () => Promise<string>) => {
		let n = 0;
		for (; n < 20; n++) {
			const answer = await tries();
			if (answer === BLOCKED) return n;
			expect(answer).toBe(WRONG);
		}
		return n;
	};
	return {
		auth,
		clock,
		recovery,
		hold,
		spendTheMinute,
		password,
		challenge,
		code,
		appCode,
		counted,
		left,
	};
}

const REFUSALS = [
	["another browser waits", APPROVAL_BUSY, "hold"],
	["the address asked too often", APPROVAL_TOO_SOON, "spendTheMinute"],
] as const;

describe.each(REFUSALS)(
	"a right sign-in refused because %s",
	(_why, words, how) => {
		test("counts nothing with the password alone", async () => {
			const t = await setup({ totp: false });
			t[how]();
			for (let i = 0; i < 8; i++) expect(await t.password()).toBe(words);
			expect(t.counted()).toBe(0);
			expect(await t.left(() => t.password("wrong"))).toBe(5);
		});

		test("counts nothing with a recovery code, which stays unspent", async () => {
			const t = await setup({ totp: true });
			const recovery = t.recovery[0] as string;
			t[how]();
			for (let i = 0; i < 8; i++)
				expect(await t.code(await t.challenge(), recovery)).toBe(words);
			expect(t.counted()).toBe(0);
			expect(t.auth.totp.status().recoveryCodesRemaining).toBe(10);
			expect(await t.left(() => t.password("wrong"))).toBe(5);
		});

		test("counts nothing with a code of the authenticator app", async () => {
			const t = await setup({ totp: true });
			t[how]();
			// every try needs the code of a step of its own; "too often" is over after a minute
			for (let i = 0; i < (how === "hold" ? 8 : 2); i++) {
				expect(await t.code(await t.challenge(), t.appCode())).toBe(words);
				t.clock.t += STEP;
			}
			expect(t.counted()).toBe(0);
			expect(await t.left(() => t.password("wrong"))).toBe(5);
		});
	},
);

describe("what a refusal of a right sign-in does not change", () => {
	// (a) somebody with the password alone
	test("with the password alone the answers are the same whether another browser waits or not", async () => {
		const answers = async (waiting: boolean) => {
			const t = await setup({ totp: true });
			if (waiting) t.hold();
			const seen = [await t.password("wrong"), await t.password()];
			const on = await t.challenge();
			for (let i = 0; i < 4; i++) seen.push(await t.code(on, "000000"));
			seen.push(await t.password(), `counted ${t.counted()}`);
			return seen;
		};
		const alone = await answers(false);
		expect(alone).toContain(BLOCKED);
		expect(await answers(true)).toEqual(alone);
	});

	// (b) the replay guard
	test("a code of the app that was accepted is not accepted again, also where the browser was refused", async () => {
		const t = await setup({ totp: true });
		const free = t.hold();
		const used = t.appCode();
		expect(await t.code(await t.challenge(), used)).toBe(APPROVAL_BUSY);
		free();
		expect(await t.code(await t.challenge(), used)).toBe(WRONG);
		t.clock.t += STEP;
		expect(await t.code(await t.challenge(), t.appCode())).toBe("approval");
	});

	// (c) wrong codes
	test("a wrong code is counted as always, also on the challenge of a refused one", async () => {
		const t = await setup({ totp: true });
		t.hold();
		const on = await t.challenge();
		expect(await t.code(on, "000000")).toBe(WRONG);
		expect(await t.code(on, t.recovery[0] as string)).toBe(APPROVAL_BUSY);
		// the wrong one alone is left: for the account, and four more for the address
		expect(t.counted()).toBe(1);
		expect(await t.left(() => t.code(on, "000000"))).toBe(4);
		expect(t.counted()).toBe(5);
	});

	// (d) nothing is reset
	test("what was counted before a refusal stays, with the password alone", async () => {
		const t = await setup({ totp: false });
		for (let i = 0; i < 4; i++) expect(await t.password("wrong")).toBe(WRONG);
		t.hold();
		expect(await t.password()).toBe(APPROVAL_BUSY);
		expect(t.counted()).toBe(4);
		expect(await t.left(() => t.password("wrong"))).toBe(1);
	});

	test("what was counted before a refusal stays, with a code of the app", async () => {
		const t = await setup({ totp: true });
		const first = await t.challenge();
		for (let i = 0; i < 3; i++)
			expect(await t.code(first, "000000")).toBe(WRONG);
		t.hold();
		expect(await t.code(first, t.appCode())).toBe(APPROVAL_BUSY);
		expect(t.counted()).toBe(3);
		expect(await t.left(() => t.password("wrong"))).toBe(2);
	});

	test("one password step is taken back once, however often its challenge is refused", async () => {
		const t = await setup({ totp: true });
		for (let i = 0; i < 3; i++) expect(await t.password("wrong")).toBe(WRONG);
		t.hold();
		const on = await t.challenge();
		for (let i = 0; i < 3; i++)
			expect(await t.code(on, t.recovery[0] as string)).toBe(APPROVAL_BUSY);
		expect(t.counted()).toBe(3);
		expect(await t.left(() => t.password("wrong"))).toBe(2);
	});
});
