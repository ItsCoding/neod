import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../../db/migrate.js";
import { openDb } from "../../db/open.js";
import { createRecords, RECORDS_MAX, RECORDS_PER_PERSON } from "./records.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

function setup() {
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	runMigrations(db);
	const clock = { now: 1_800_000_000_000 };
	const records = createRecords(db, () => clock.now);
	const rows = () =>
		db.$client.prepare("select * from oidc_record").all() as Record<
			string,
			unknown
		>[];
	return { db, clock, records, rows };
}

/** A code of `person` at `client`, under the grant `grant`. */
const code = (person = "sam", client = "app", grant = "g1") => ({
	jti: "the-code-itself",
	kind: "AuthorizationCode",
	accountId: person,
	clientId: client,
	grantId: grant,
});

describe("the provider's records", () => {
	test("no row holds the id or a jti", () => {
		const { records, rows } = setup();
		records.upsert("AuthorizationCode", "the-code-itself", code(), 60);
		records.upsert(
			"Session",
			"the-cookie-itself",
			{ jti: "the-cookie-itself", uid: "u1", accountId: "sam" },
			600,
		);
		const kept = JSON.stringify(rows());
		expect(rows()).toHaveLength(2);
		expect(kept).not.toContain("the-code-itself");
		expect(kept).not.toContain("the-cookie-itself");
		expect(kept).not.toContain("jti");
	});

	test("find gives back what was stored, with consumed after use", () => {
		const { records, clock } = setup();
		records.upsert("AuthorizationCode", "the-code-itself", code(), 60);
		expect(records.find("AuthorizationCode", "the-code-itself")).toEqual(
			code(),
		);
		expect(records.find("AccessToken", "the-code-itself")).toBeNull();
		expect(records.find("AuthorizationCode", "another")).toBeNull();
		expect(records.consume("AuthorizationCode", "the-code-itself")).toBe(true);
		expect(records.find("AuthorizationCode", "the-code-itself")).toEqual({
			...code(),
			consumed: Math.floor(clock.now / 1000),
		});
		// written again, it stays used
		records.upsert("AuthorizationCode", "the-code-itself", code(), 60);
		expect(records.consume("AuthorizationCode", "the-code-itself")).toBe(false);
	});

	test("a session is found by its uid, without its id", () => {
		const { records } = setup();
		records.upsert("Session", "s", { jti: "s", uid: "u1", accountId: "a" }, 60);
		expect(records.findByUid("Session", "u1")).toEqual({
			uid: "u1",
			accountId: "a",
		});
		expect(records.findByUid("Session", "u2")).toBeNull();
		expect(records.findByUid("Grant", "u1")).toBeNull();
	});

	test("a code is used once, also with ten at the same moment", async () => {
		const { records } = setup();
		records.upsert("AuthorizationCode", "c", code(), 60);
		const used = await Promise.all(
			Array.from({ length: 10 }, async () =>
				records.consume("AuthorizationCode", "c"),
			),
		);
		expect(used.filter(Boolean)).toHaveLength(1);
		expect(records.consume("AuthorizationCode", "never-made")).toBe(false);
	});

	test("expired is nothing, and the sweep takes it away", () => {
		const { records, clock, rows } = setup();
		records.upsert("Session", "s", { uid: "u1", accountId: "a" }, 60);
		records.upsert("AuthorizationCode", "c", code(), 60);
		clock.now += 59_999;
		expect(records.find("Session", "s")).not.toBeNull();
		clock.now += 1;
		expect(records.find("Session", "s")).toBeNull();
		expect(records.findByUid("Session", "u1")).toBeNull();
		expect(records.consume("AuthorizationCode", "c")).toBe(false);
		expect(rows()).toHaveLength(2);
		records.sweep();
		expect(rows()).toEqual([]);
	});

	test("one destroyed is gone", () => {
		const { records } = setup();
		records.upsert("Grant", "g1", { accountId: "a", clientId: "app" }, 60);
		records.destroy("Grant", "g1");
		expect(records.find("Grant", "g1")).toBeNull();
	});

	test("revoking a grant takes its code and token", () => {
		const { records } = setup();
		records.upsert("AuthorizationCode", "c", code(), 60);
		records.upsert("AccessToken", "t", code(), 60);
		records.upsert("AccessToken", "t2", code("sam", "app", "g2"), 60);
		records.revokeByGrantId("g1");
		expect(records.find("AuthorizationCode", "c")).toBeNull();
		expect(records.find("AccessToken", "t")).toBeNull();
		expect(records.find("AccessToken", "t2")).not.toBeNull();
	});

	test("ending a person takes theirs only, at one app or all", () => {
		const { records, rows } = setup();
		records.upsert("Session", "s-sam", { uid: "1", accountId: "sam" }, 60);
		records.upsert("AccessToken", "sam-one", code("sam", "one"), 60);
		records.upsert("AccessToken", "sam-two", code("sam", "two"), 60);
		records.upsert("AccessToken", "robin-one", code("robin", "one"), 60);
		expect(records.endFor("sam", "one")).toBe(1);
		expect(records.find("AccessToken", "sam-one")).toBeNull();
		expect(records.find("AccessToken", "sam-two")).not.toBeNull();
		expect(records.find("Session", "s-sam")).not.toBeNull();
		expect(records.endFor("sam")).toBe(2);
		// beside the row that remembers the end of sam's sign-ins
		expect(rows().filter((row) => row.model !== "Ended")).toHaveLength(1);
		expect(records.find("AccessToken", "robin-one")).not.toBeNull();
	});

	test("ending an app takes what everybody holds at it", () => {
		const { records } = setup();
		records.upsert("AccessToken", "sam-one", code("sam", "one"), 60);
		records.upsert("AccessToken", "robin-one", code("robin", "one"), 60);
		records.upsert("AccessToken", "sam-two", code("sam", "two"), 60);
		expect(records.endClient("one")).toBe(2);
		expect(records.find("AccessToken", "sam-two")).not.toBeNull();
	});

	test("one person holds so many and no more, others are not held by it", () => {
		const { records, clock } = setup();
		for (let i = 0; i < RECORDS_PER_PERSON; i++)
			expect(records.upsert("Grant", `g${i}`, { accountId: "sam" }, 60)).toBe(
				"stored",
			);
		expect(records.upsert("Grant", "more", { accountId: "sam" }, 60)).toBe(
			"full",
		);
		expect(records.upsert("Grant", "g1", { accountId: "sam" }, 60)).toBe(
			"stored",
		);
		expect(records.upsert("Grant", "theirs", { accountId: "robin" }, 60)).toBe(
			"stored",
		);
		clock.now += 61_000;
		expect(records.upsert("Grant", "more", { accountId: "sam" }, 60)).toBe(
			"stored",
		);
	});

	test("ending a person is remembered for as long as a sign-in could wait", () => {
		const { records, clock } = setup();
		expect(records.endedAt("sam")).toBeNull();
		records.endFor("sam", "one");
		expect(records.endedAt("sam")).toBeNull();
		records.endFor("sam");
		const at = clock.now;
		expect(records.endedAt("sam")).toBe(at);
		expect(records.endedAt("robin")).toBeNull();
		// a passkey answer waits ten minutes at most before it is followed
		clock.now += 10 * 60_000;
		records.sweep();
		expect(records.endedAt("sam")).toBe(at);
		clock.now += 10 * 60_000;
		expect(records.endedAt("sam")).toBeNull();
	});

	test("the 2001st record is refused, and one already there can still be updated", () => {
		const { records, clock, db } = setup();
		db.$client.transaction(() => {
			for (let i = 0; i < RECORDS_MAX; i++)
				expect(
					records.upsert(
						"Grant",
						`g${i}`,
						{ accountId: `a${i}` },
						i ? 600 : 60,
					),
				).toBe("stored");
		})();
		expect(RECORDS_MAX).toBe(2000);
		expect(records.upsert("Grant", "one-more", {}, 600)).toBe("full");
		expect(records.upsert("Grant", "g5", { accountId: "b" }, 600)).toBe(
			"stored",
		);
		expect(records.find("Grant", "g5")).toEqual({ accountId: "b", jti: "g5" });
		// one that ran out makes room, before the sweep has come by
		clock.now += 61_000;
		expect(records.upsert("Grant", "one-more", {}, 600)).toBe("stored");
	});

	test("what was written while the clock was ahead has run out once the clock is right again", () => {
		const { records, clock } = setup();
		const right = clock.now;
		clock.now = right + 86_400_000;
		records.upsert("AuthorizationCode", "the-code", code(), 60);
		records.upsert("Session", "the-session", { accountId: "sam" }, 600);
		clock.now = right;
		expect(records.find("AuthorizationCode", "the-code")).toBeNull();
		expect(records.consume("AuthorizationCode", "the-code")).toBe(false);
		expect(records.find("Session", "the-session")).toBeNull();
		// one that is written now is as good as ever
		records.upsert("AuthorizationCode", "another", code(), 60);
		expect(records.consume("AuthorizationCode", "another")).toBe(true);
	});

	test("an end noted while the clock was ahead still ends what was open, and counts from the right time on", () => {
		const { records, clock } = setup();
		const right = clock.now;
		clock.now = right + 86_400_000;
		records.endFor("robin");
		clock.now = right;
		records.sweep();
		// what was open is ended
		expect(records.endedAt("robin")).toBe(right);
		// and a sign-in made after that is not
		clock.now = right + 60_000;
		expect(records.endedAt("robin")).toBe(right);
	});
});
