import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { appPerson } from "../db/schema.js";
import { publicPerson } from "./public-person.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

type State = "invited" | "active" | "off" | "removed";

function world() {
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	runMigrations(db);
	db.update(appPerson)
		.set({ shortName: "sam", email: "Sam@Example.com", updatedAt: 1 })
		.where(eq(appPerson.kind, "owner"))
		.run();
	const owner = db.select().from(appPerson).get();
	const guest = (name: string, email: string, state: State) =>
		db
			.insert(appPerson)
			.values({
				id: `${name}`.padEnd(32, "0"),
				kind: "guest",
				shortName: name,
				email,
				displayName: name === "robin" ? "Robin A." : "",
				state,
				createdAt: 1,
				updatedAt: 1,
			})
			.run();
	return { db, owner, guest };
}

const subOf = (email: string) =>
	`cf:${createHash("sha256").update(email).digest("hex").slice(0, 32)}`;

describe("who Cloudflare let in", () => {
	test("the owner is external here, under their own name", () => {
		const w = world();
		expect(publicPerson(w.db, "sam@example.com")).toEqual({
			kind: "person",
			person: {
				id: w.owner?.id,
				shortName: "sam",
				email: "Sam@Example.com",
				name: "sam",
				groups: ["external"],
				via: "cloudflare",
			},
		});
	});

	test("a guest likewise, also one who only was invited", () => {
		const w = world();
		w.guest("robin", "robin@example.com", "invited");
		expect(publicPerson(w.db, "ROBIN@example.com")).toMatchObject({
			kind: "person",
			person: {
				shortName: "robin",
				email: "robin@example.com",
				name: "Robin A.",
				groups: ["external"],
			},
		});
	});

	test("an unknown e-mail is its own short name", () => {
		const w = world();
		expect(publicPerson(w.db, "New.One@example.org")).toEqual({
			kind: "person",
			person: {
				id: subOf("new.one@example.org"),
				shortName: "new.one@example.org",
				email: "new.one@example.org",
				name: "new.one@example.org",
				groups: ["external"],
				via: "cloudflare",
			},
		});
	});

	test.each(["off", "removed"] as const)(
		"somebody who is %s is blocked, whatever the case of the e-mail",
		(state) => {
			const w = world();
			w.guest("robin", "Robin@example.com", state);
			expect(publicPerson(w.db, "robin@EXAMPLE.com")).toEqual({
				kind: "blocked",
				personId: "robin".padEnd(32, "0"),
			});
		},
	);

	test("is read at every call", () => {
		const w = world();
		w.guest("robin", "robin@example.com", "active");
		expect(publicPerson(w.db, "robin@example.com")?.kind).toBe("person");
		w.db
			.update(appPerson)
			.set({ state: "off" })
			.where(eq(appPerson.shortName, "robin"))
			.run();
		expect(publicPerson(w.db, "robin@example.com")?.kind).toBe("blocked");
	});

	test("one e-mail cannot stand for two people, so a blocked one cannot be added again", () => {
		const w = world();
		w.guest("robin", "robin@example.com", "removed");
		expect(() => w.guest("robin2", "ROBIN@example.com", "active")).toThrow();
	});

	test("two unknown e-mails are two subjects, one e-mail always the same", () => {
		const w = world();
		const id = (email: string) => {
			const found = publicPerson(w.db, email);
			return found?.kind === "person" ? found.person.id : "";
		};
		expect(id("a@example.org")).toBe(id("A@example.org"));
		expect(id("a@example.org")).not.toBe(id("b@example.org"));
	});

	test("an e-mail neod cannot pass on names nobody", () => {
		const w = world();
		for (const email of [
			"",
			"nobody",
			"a b@example.com",
			"a@example.com\r\nRemote-Groups: owner",
			`${"a".repeat(300)}@example.com`,
		])
			expect(publicPerson(w.db, email), JSON.stringify(email)).toBeNull();
	});
});
