import { eq } from "drizzle-orm";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { appClient, appGrant, appPerson } from "../db/schema.js";
import { clientOf, renewClient, saveClient } from "./clients.js";
import { CODE_TTL_MS, Codes } from "./codes.js";
import { headerValue, identityHeaders, personOf } from "./identity.js";
import { askPage, renderPage } from "./pages.js";
import {
	PENDING_PER_APP,
	PENDING_PER_SENDER,
	PENDING_TOTAL,
	PENDING_TTL_MS,
	Pending,
	pendingCookie,
	TOKEN,
} from "./pending.js";
import { PAGE_STYLE } from "./style.js";

// The small parts of signing in to apps: pending sign-ins, codes, the rules of an address, the identity headers, pages.

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

function memoryDb(): Db {
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	runMigrations(db);
	return db;
}

let now = 1_800_000_000_000;
const clock = () => now;

describe("pending sign-ins", () => {
	test("an id and a secret of their own, 32 random bytes each", () => {
		const pending = new Pending<number>(clock);
		const a = pending.create("app", 1, "a");
		const b = pending.create("app", 2, "a");
		for (const token of [a.id, a.secret, b.id, b.secret])
			expect(token).toMatch(TOKEN);
		expect(new Set([a.id, a.secret, b.id, b.secret]).size).toBe(4);
		expect([pending.get(a.id), pending.get(b.id)]).toEqual([1, 2]);
	});

	test("held by its own secret only", () => {
		const pending = new Pending<number>(clock);
		const a = pending.create("app", 1, "a");
		const b = pending.create("app", 2, "a");
		expect(pending.heldBy(a.id, a.secret)).toBe(true);
		for (const secret of [b.secret, a.id, "", null, `${a.secret}x`])
			expect(pending.heldBy(a.id, secret)).toBe(false);
		expect(pending.heldBy("unknown", a.secret)).toBe(false);
	});

	test("gone after ten minutes", () => {
		const pending = new Pending<number>(clock);
		const a = pending.create("app", 1, "a");
		now += PENDING_TTL_MS - 1;
		expect(pending.get(a.id)).toBe(1);
		now += 1;
		expect(pending.get(a.id)).toBeNull();
		expect(pending.heldBy(a.id, a.secret)).toBe(false);
	});

	test("at most 20 per app, the oldest goes; another app is not pushed out", () => {
		const pending = new Pending<number>(clock);
		const other = pending.create("other", 0, "b");
		const made = Array.from({ length: PENDING_PER_APP + 1 }, (_, i) =>
			pending.create("app", i, `device-${i}`),
		);
		expect(pending.get(made[0]?.id ?? "")).toBeNull();
		expect(pending.get(made[1]?.id ?? "")).toBe(1);
		expect(pending.get(other.id)).toBe(0);
		expect(pending.size()).toBe(PENDING_PER_APP + 1);
	});

	test("one sender holds five for an app, and its own oldest goes, not another's", () => {
		const pending = new Pending<number>(clock);
		const owner = pending.create("app", 0, "owner");
		const loud = Array.from({ length: PENDING_PER_APP * 2 }, (_, i) =>
			pending.create("app", i, "loud"),
		);
		expect(pending.get(owner.id)).toBe(0);
		expect(loud.filter((s) => pending.get(s.id) !== null)).toEqual(
			loud.slice(-PENDING_PER_SENDER),
		);
	});

	test("at most 500 in all", () => {
		const pending = new Pending<number>(clock);
		const first = pending.create("app-0", 0, "a");
		for (let i = 1; i <= PENDING_TOTAL; i++)
			pending.create(`app-${i}`, i, `device-${i}`);
		expect(pending.size()).toBe(PENDING_TOTAL);
		expect(pending.get(first.id)).toBeNull();
	});

	test("each sign-in has a cookie of its own name", () => {
		const pending = new Pending<number>(clock);
		const a = pending.create("app", 1, "a");
		const b = pending.create("app", 2, "a");
		expect(pendingCookie("__Host-neo_hop", a.id)).not.toBe(
			pendingCookie("__Host-neo_hop", b.id),
		);
	});
});

describe("codes", () => {
	test("good once", () => {
		const codes = new Codes<string>(clock);
		const code = codes.issue("a");
		expect(code).toMatch(TOKEN);
		expect(codes.redeem(code)).toBe("a");
		expect(codes.redeem(code)).toBeNull();
	});

	test("ten redemptions of one code give exactly one", async () => {
		const codes = new Codes<string>(clock);
		const code = codes.issue("a");
		const got = await Promise.all(
			Array.from({ length: 10 }, async () => codes.redeem(code)),
		);
		expect(got.filter((v) => v !== null)).toEqual(["a"]);
	});

	test("good for 60 seconds, not longer", () => {
		const codes = new Codes<string>(clock);
		const late = codes.issue("late");
		const inTime = codes.issue("in time");
		now += CODE_TTL_MS;
		expect(codes.redeem(inTime)).toBe("in time");
		now += 1;
		expect(codes.redeem(late)).toBeNull();
	});

	test("nothing for a made-up or malformed code", () => {
		const codes = new Codes<string>(clock);
		codes.issue("a");
		for (const code of ["", "x", "A".repeat(43), "../".repeat(20)])
			expect(codes.redeem(code)).toBeNull();
	});
});

describe("the sign-in rules of an address", () => {
	const owner = { kind: "stack", id: "immich" } as const;
	const policy = {
		require: "session",
		tellApp: true,
		skipLan: false,
		openPaths: [],
	} as const;
	const input = {
		name: "Immich",
		policy: { ...policy, openPaths: [] },
		enabled: true,
	};

	test("kept under the owner of the route, with an id that stays", () => {
		const db = memoryDb();
		const id = saveClient(db, 1, owner, input);
		expect(saveClient(db, 2, owner, { ...input, name: "Photos" })).toBe(id);
		expect(clientOf(db, owner)).toEqual({
			id,
			name: "Photos",
			policy,
			portsConfirmed: false,
		});
		expect(clientOf(db, { ...owner, slot: "b" })).toBeNull();
		expect(clientOf(db, { kind: "app", id: "immich" })).toBeNull();
	});

	test("an address that leads elsewhere gets a new id, its sign-ins end, and the old id can be put back", () => {
		const db = memoryDb();
		const id = saveClient(db, 1, owner, input);
		const other = saveClient(db, 1, { ...owner, slot: "b" }, input);
		const person = db.select().from(appPerson).get();
		const grant = (clientId: string) =>
			db
				.insert(appGrant)
				.values({
					id: `g-${clientId}`,
					tokenHash: `h-${clientId}`,
					kind: "login",
					personId: person?.id as string,
					routeId: "r",
					clientId,
					host: "immich.lab.example.net",
					subject: "s",
					network: "lan",
					createdAt: 1,
					expiresAt: 2,
					lastSeenAt: 1,
				} as typeof appGrant.$inferInsert)
				.run();
		grant(id);
		grant(other);

		const undo = renewClient(db, "stack", "immich", "");
		const renewed = clientOf(db, owner);
		expect(renewed?.id).not.toBe(id);
		expect(renewed).toMatchObject({ name: "Immich", policy });
		// only this address, its grants with it
		expect(clientOf(db, { ...owner, slot: "b" })?.id).toBe(other);
		expect(
			db
				.select()
				.from(appGrant)
				.all()
				.map((g) => g.clientId),
		).toEqual([other]);

		undo();
		expect(clientOf(db, owner)?.id).toBe(id);

		// without a slot, every address of the owner
		renewClient(db, "stack", "immich");
		expect(clientOf(db, owner)?.id).not.toBe(id);
		expect(clientOf(db, { ...owner, slot: "b" })?.id).not.toBe(other);
	});

	test("switched off or unreadable: none", () => {
		const db = memoryDb();
		saveClient(db, 1, owner, { ...input, enabled: false });
		expect(clientOf(db, owner)).toBeNull();
		saveClient(db, 1, owner, input);
		db.update(appClient)
			.set({ policy: { require: "nothing" } })
			.run();
		expect(clientOf(db, owner)).toBeNull();
	});
});

describe("the identity headers", () => {
	const ownerId = (db: Db) =>
		db.select().from(appPerson).where(eq(appPerson.kind, "owner")).get()
			?.id as string;
	const set = (db: Db, change: Partial<typeof appPerson.$inferInsert>) =>
		db.update(appPerson).set(change).where(eq(appPerson.kind, "owner")).run();

	test("short name, e-mail, name and the group owner", () => {
		const db = memoryDb();
		set(db, {
			shortName: "sam",
			email: "sam@example.com",
			displayName: "Sam Example",
		});
		expect(identityHeaders(db, ownerId(db))).toEqual({
			"remote-user": "sam",
			"remote-email": "sam@example.com",
			"remote-name": "Sam Example",
			"remote-groups": "owner",
		});
	});

	test("no e-mail: none is sent; no display name: the short name", () => {
		const db = memoryDb();
		expect(identityHeaders(db, ownerId(db))).toEqual({
			"remote-user": "owner",
			"remote-name": "owner",
			"remote-groups": "owner",
		});
	});

	test("a guest has the group guest, and each is nobody under the other's kind", () => {
		const db = memoryDb();
		const guest = "b".repeat(32);
		db.insert(appPerson)
			.values({
				id: guest,
				kind: "guest",
				shortName: "robin",
				email: "robin@example.com",
				state: "active",
				createdAt: 1,
				updatedAt: 1,
			})
			.run();
		expect(personOf(db, guest, "guest")).toMatchObject({
			shortName: "robin",
			groups: ["guest"],
		});
		expect(personOf(db, guest, "owner")).toBeNull();
		expect(personOf(db, ownerId(db), "guest")).toBeNull();
		for (const state of ["invited", "off", "removed"] as const) {
			db.update(appPerson).set({ state }).where(eq(appPerson.id, guest)).run();
			expect(personOf(db, guest, "guest"), state).toBeNull();
		}
	});

	test("nothing for somebody unknown or a short name that is none", () => {
		const db = memoryDb();
		expect(identityHeaders(db, "0".repeat(32))).toBeNull();
		set(db, { shortName: "Sam\r\nRemote-User: root" });
		expect(identityHeaders(db, ownerId(db))).toBeNull();
	});

	test("a display name cannot add a header line, and reads back by percent-decoding", () => {
		const hostile = "Sam\r\nRemote-User: root\u0000\u2028{env.HOME}";
		const value = headerValue(hostile);
		expect(value).toMatch(/^[\u0020-\u007e]*$/);
		expect(value).toBe("SamRemote-User: root{env.HOME}");
		expect(headerValue("  Björn Müller 日本 100%  ")).toBe(
			"Bj%C3%B6rn M%C3%BCller %E6%97%A5%E6%9C%AC 100%25",
		);
		expect(decodeURIComponent(headerValue("Björn 50% 日"))).toBe(
			"Björn 50% 日",
		);
		expect(headerValue("Plain Name")).toBe("Plain Name");
		// half of a surrogate pair is no text: it must not throw
		expect(headerValue("a\ud800b")).toBe("a%EF%BF%BDb");
	});
});

describe("pages", () => {
	test("every value is escaped, and there is no script and no style of its own", () => {
		const html = renderPage(
			askPage(
				'<script>alert(1)</script>"',
				"a&b'<i>",
				'https://x/"><script>y</script>',
			),
		);
		expect(html).not.toContain("<script");
		// the one stylesheet every page carries, and no other
		expect(html.replace(`<style>${PAGE_STYLE}</style>`, "")).not.toContain(
			"<style",
		);
		expect(html).not.toContain("<i>");
		expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;&quot;");
		expect(html).toContain("a&amp;b&#39;&lt;i&gt;");
		expect(html).toContain('href="https://x/&quot;&gt;&lt;script&gt;y');
	});
});
