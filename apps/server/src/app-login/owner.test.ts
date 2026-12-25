import { eq } from "drizzle-orm";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { appPerson, audit } from "../db/schema.js";
import { nameOwnerPerson } from "./ground.js";
import { ownerDetails, setOwnerDetails } from "./owner.js";

// What apps are told about the owner, set from the panel or the command line.

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

function db() {
	const d = openDb(":memory:");
	runMigrations(d);
	cleanup.push(() => d.$client.close());
	return d;
}

const guest = (
	d: ReturnType<typeof db>,
	over: Partial<typeof appPerson.$inferInsert> = {},
) =>
	d
		.insert(appPerson)
		.values({
			id: "b".repeat(32),
			kind: "guest",
			shortName: "robin",
			email: "robin@example.com",
			state: "active",
			createdAt: 1,
			updatedAt: 1,
			...over,
		})
		.run();

const owner = (d: ReturnType<typeof db>) =>
	d.select().from(appPerson).where(eq(appPerson.kind, "owner")).get();

const code = (fn: () => unknown) => {
	try {
		fn();
		return null;
	} catch (error) {
		return (error as { code?: string }).code;
	}
};

describe("the owner's details", () => {
	test("are read as they are stored", () => {
		const d = db();
		expect(ownerDetails(d)).toEqual({
			shortName: "owner",
			email: null,
			displayName: "",
		});
		setOwnerDetails(
			d,
			5,
			{ shortName: "sam", email: "sam@example.com", displayName: "  Sam  " },
			{},
		);
		expect(ownerDetails(d)).toEqual({
			shortName: "sam",
			email: "sam@example.com",
			displayName: "Sam",
		});
	});

	test("what is left out stays", () => {
		const d = db();
		setOwnerDetails(d, 5, { email: "sam@example.com", displayName: "Sam" }, {});
		setOwnerDetails(d, 6, { displayName: "Sam B" }, {});
		expect(ownerDetails(d)).toMatchObject({
			email: "sam@example.com",
			displayName: "Sam B",
		});
	});

	test.each(["off", "removed", "invited", "active"] as const)(
		"a short name a guest has is refused, whatever the case (%s)",
		(state) => {
			const d = db();
			guest(d, { shortName: "Robin", state });
			expect(
				code(() =>
					setOwnerDetails(d, 5, { shortName: "robin", displayName: "x" }, {}),
				),
			).toBe("CONFLICT");
			// and nothing else of the call is stored
			expect(ownerDetails(d)).toMatchObject({
				shortName: "owner",
				displayName: "",
			});
		},
	);

	test("an e-mail a guest has is refused, whatever the case", () => {
		const d = db();
		guest(d, { email: "Robin@Example.com", state: "removed" });
		expect(
			code(() => setOwnerDetails(d, 5, { email: "robin@example.com" }, {})),
		).toBe("CONFLICT");
		expect(ownerDetails(d)?.email).toBeNull();
	});

	test.each([
		["a short name of other letters", { shortName: "Sam B" }],
		["an address that is none", { email: "not an address" }],
		["a name of two lines", { displayName: "Sam\nRemote-User: x" }],
		["a name past its length", { displayName: "x".repeat(101) }],
	])("%s is refused", (_what, input) => {
		const d = db();
		expect(code(() => setOwnerDetails(d, 5, input, {}))).toBe("INVALID");
	});

	test("a changed short name stays over a restart", () => {
		const d = db();
		setOwnerDetails(d, 5, { shortName: "sam" }, {});
		nameOwnerPerson(d, "user", 9);
		expect(ownerDetails(d)?.shortName).toBe("sam");
	});

	test("details saved with the short name as it is leave it to the install", () => {
		const d = db();
		setOwnerDetails(d, 5, { shortName: "owner", email: null }, {});
		expect(owner(d)?.updatedAt).toBe(0);
		nameOwnerPerson(d, "user", 9);
		expect(ownerDetails(d)?.shortName).toBe("user");
	});

	test("an e-mail can be removed", () => {
		const d = db();
		setOwnerDetails(d, 5, { email: "sam@example.com" }, {});
		setOwnerDetails(d, 6, { email: null }, {});
		expect(ownerDetails(d)?.email).toBeNull();
	});

	test("the audit says who changed them, with no name and no e-mail", () => {
		const d = db();
		setOwnerDetails(
			d,
			5,
			{ shortName: "sam", email: "sam@example.com", displayName: "Sam" },
			{ actor: "owner-1", ip: "192.168.1.10" },
		);
		const rows = d.select().from(audit).all();
		expect(rows).toEqual([
			expect.objectContaining({
				actor: "owner-1",
				action: "app-login.owner.changed",
				ip: "192.168.1.10",
				target: null,
				detail: null,
			}),
		]);
		expect(JSON.stringify(rows)).not.toMatch(/sam|Sam/);
	});
});
