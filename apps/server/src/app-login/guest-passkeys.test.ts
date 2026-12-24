import { eq } from "drizzle-orm";
import { afterEach, describe, expect, test } from "vitest";
import { setGatewayNames } from "../../test/signin.js";
import { createSoftAuthenticator } from "../../test/webauthn.js";
import { createPasskeys } from "../auth/passkeys.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import {
	appInvite,
	appPasskey,
	appPerson,
	audit,
	owner,
	passkey,
} from "../db/schema.js";
import { createGuestPasskeys, MAX_GUEST_PASSKEYS } from "./guest-passkeys.js";
import { createGuests } from "./guests.js";

const T0 = 1_800_000_000_000;
const RP = "example.net";
const ORIGIN = "https://login.lab.example.net";
const SIBLING = "https://immich.lab.example.net";
const by = { actor: "owner" };

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

function world() {
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	runMigrations(db);
	db.insert(owner)
		.values({ id: "owner", passwordHash: "x", createdAt: 1 })
		.run();
	db.update(appPerson)
		.set({ email: "sam@example.com", updatedAt: 1 })
		.where(eq(appPerson.kind, "owner"))
		.run();
	const clock = { now: T0 };
	const guests = createGuests(db, () => clock.now);
	const passkeys = createGuestPasskeys(db, {
		now: () => clock.now,
		rpId: () => RP,
		origin: () => ORIGIN,
	});
	const invite = (shortName = "robin") => {
		const made = guests.add(
			{ name: shortName, email: `${shortName}@example.com`, shortName },
			by,
		);
		const open = guests.invitation(made.secret);
		if (!open || "closed" in open) throw new Error("no invitation");
		return { ...made, inviteId: open.inviteId };
	};
	/** A whole registration with a software passkey. */
	const register = async (
		invited: { id: string; inviteId: string },
		device = createSoftAuthenticator(),
		answer: { origin?: string; uv?: boolean } = {},
	) => {
		const options = await passkeys.registrationOptions(invited.id);
		const made = await passkeys.register(
			invited.inviteId,
			"Phone",
			options.challenge,
			device.register(options, { origin: ORIGIN, ...answer }),
		);
		return { ...made, device, options };
	};
	const signIn = async (
		device: ReturnType<typeof createSoftAuthenticator>,
		answer: Partial<Parameters<typeof device.assert>[1]> = {},
	) => {
		const options = await passkeys.signInOptions();
		return passkeys.signIn(
			options.challenge,
			device.assert(options, { origin: ORIGIN, ...answer }),
			"lan",
		);
	};
	return { db, clock, guests, passkeys, invite, register, signIn };
}

const rows = (w: ReturnType<typeof world>) =>
	w.db.select().from(appPasskey).all();

describe("a guest's passkeys", () => {
	test("a passkey with user verification makes the guest active and uses the link up", async () => {
		const w = world();
		const robin = w.invite();
		const made = await w.register(robin);
		expect(made.personId).toBe(robin.id);
		expect(w.guests.get(robin.id)?.state).toBe("active");
		expect(w.guests.invitation(robin.secret)).toEqual({ closed: "used" });
		expect(rows(w)).toMatchObject([
			{ id: made.passkeyId, personId: robin.id, rpId: RP, name: "Phone" },
		]);
		expect(made.options.user.name).toBe("robin@example.com");
		expect(made.options.authenticatorSelection).toMatchObject({
			residentKey: "required",
			userVerification: "required",
		});
		expect(await w.signIn(made.device)).toEqual({
			personId: robin.id,
			passkeyId: made.passkeyId,
			state: "active",
		});
		expect(rows(w)[0]).toMatchObject({
			lastUsedAt: T0,
			lastUsedNetwork: "lan",
		});
	});

	test("without user verification nothing is stored and the link stays open", async () => {
		const w = world();
		const robin = w.invite();
		await expect(
			w.register(robin, createSoftAuthenticator(), { uv: false }),
		).rejects.toThrow();
		expect(rows(w)).toEqual([]);
		expect(w.guests.get(robin.id)?.state).toBe("invited");
		expect(w.guests.invitation(robin.secret)).toMatchObject({
			inviteId: robin.inviteId,
		});
		const made = await w.register(robin);
		await expect(w.signIn(made.device, { uv: false })).resolves.toBeNull();
	});

	test("an answer from a sibling origin is refused", async () => {
		const w = world();
		const robin = w.invite();
		await expect(
			w.register(robin, createSoftAuthenticator(), { origin: SIBLING }),
		).rejects.toThrow();
		expect(rows(w)).toEqual([]);
		const made = await w.register(robin);
		await expect(
			w.signIn(made.device, { origin: SIBLING }),
		).resolves.toBeNull();
	});

	test("two answers for one link store one passkey", async () => {
		const w = world();
		const robin = w.invite();
		const done = await Promise.allSettled([
			w.register(robin),
			w.register(robin),
		]);
		expect(done.map((d) => d.status).sort()).toEqual(["fulfilled", "rejected"]);
		expect(rows(w)).toHaveLength(1);
	});

	test("an ended, replaced or switched-off link stores nothing", async () => {
		const w = world();
		const late = w.invite("late");
		w.clock.now = T0 + 4 * 24 * 3_600_000;
		await expect(w.register(late)).rejects.toThrow(/no longer works/);
		w.clock.now = T0;
		const off = w.invite("off");
		const options = await w.passkeys.registrationOptions(off.id);
		w.guests.switchOff(off.id, by);
		await expect(
			w.passkeys.register(
				off.inviteId,
				"Phone",
				options.challenge,
				createSoftAuthenticator().register(options, { origin: ORIGIN }),
			),
		).rejects.toThrow(/no longer works/);
		await expect(w.passkeys.registrationOptions(off.id)).rejects.toThrow();
		expect(rows(w)).toEqual([]);
	});

	test("a guest switched off while the passkey is made gets none, also with the link still there", async () => {
		const w = world();
		const robin = w.invite();
		const options = await w.passkeys.registrationOptions(robin.id);
		// the state alone, so that the link is not what refuses
		w.db
			.update(appPerson)
			.set({ state: "off" })
			.where(eq(appPerson.id, robin.id))
			.run();
		await expect(
			w.passkeys.register(
				robin.inviteId,
				"Phone",
				options.challenge,
				createSoftAuthenticator().register(options, { origin: ORIGIN }),
			),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(rows(w)).toEqual([]);
	});

	test("the user handle is not the id apps see", async () => {
		const w = world();
		const robin = w.invite();
		const made = await w.register(robin);
		const handle = w.db
			.select()
			.from(appPerson)
			.where(eq(appPerson.id, robin.id))
			.get()?.userHandle;
		expect(made.options.user.id).toBe(handle);
		expect(
			Buffer.from(made.options.user.id, "base64url").toString("hex"),
		).not.toContain(robin.id);
		await expect(
			w.signIn(made.device, { userHandle: "c29tZWJvZHk" }),
		).resolves.toBeNull();
	});

	test("the owner's passkey is unknown here, a guest's passkey is unknown at the panel", async () => {
		const w = world();
		const mine = createSoftAuthenticator();
		w.db
			.insert(passkey)
			.values({
				id: "o1",
				credentialId: mine.credentialId,
				publicKey: Buffer.from([1]),
				counter: 0,
				deviceType: "singleDevice",
				backedUp: false,
				rpId: RP,
				name: "Owner's",
				createdAt: 1,
			})
			.run();
		await expect(w.signIn(mine, { userHandle: null })).resolves.toBeNull();

		const robin = await w.register(w.invite());
		setGatewayNames(w.db, RP);
		const panel = createPasskeys(w.db, {
			now: () => T0,
			totpEnabled: () => false,
		});
		const binding = {
			purpose: "login" as const,
			network: "lan" as const,
			ip: "192.168.1.5",
			origin: "https://neo.lab.example.net",
			allowedOrigins: ["https://neo.lab.example.net"],
			sessionId: null,
		};
		const options = await panel.authenticationOptions(binding);
		await expect(
			panel.verifyAuthentication(
				binding,
				options.challenge,
				robin.device.assert(options, { origin: binding.origin }),
			),
		).resolves.toEqual({ ok: false, reason: "unknown" });
	});

	test("a counter that goes back is refused", async () => {
		const w = world();
		const robin = await w.register(w.invite());
		expect(await w.signIn(robin.device, { counter: 5 })).not.toBeNull();
		for (const counter of [5, 4, 0])
			await expect(w.signIn(robin.device, { counter })).resolves.toBeNull();
		expect(await w.signIn(robin.device, { counter: 6 })).not.toBeNull();
		const line = w.db
			.select()
			.from(audit)
			.where(eq(audit.action, "guest.passkey.counter"))
			.all();
		expect(line).toHaveLength(3);
		expect(line[0]).toMatchObject({ target: robin.personId });
	});

	test("no sixth passkey", async () => {
		const w = world();
		const robin = w.invite();
		let inviteId = robin.inviteId;
		for (let n = 0; n < MAX_GUEST_PASSKEYS; n++) {
			await w.register({ id: robin.id, inviteId });
			const next = w.guests.newLink(robin.id, by);
			const open = w.guests.invitation(next.secret);
			if (!open || "closed" in open) throw new Error("no invitation");
			inviteId = open.inviteId;
		}
		expect(MAX_GUEST_PASSKEYS).toBe(5);
		await expect(w.register({ id: robin.id, inviteId })).rejects.toThrow(/5/);
		expect(rows(w)).toHaveLength(5);
		// the link is not used up by a try that stored nothing
		expect(
			w.db.select().from(appInvite).where(eq(appInvite.id, inviteId)).get()
				?.usedAt,
		).toBeNull();
	});

	test("the last one stays when asked to keep one", async () => {
		const w = world();
		const robin = await w.register(w.invite());
		expect(w.passkeys.list(robin.personId)).toEqual([
			{
				id: robin.passkeyId,
				name: "Phone",
				createdAt: T0,
				lastUsedAt: null,
				lastUsedNetwork: null,
			},
		]);
		expect(() =>
			w.passkeys.remove(robin.personId, robin.passkeyId, by, { keepOne: true }),
		).toThrow(/only passkey/);
		const other = w.invite("kim");
		expect(() =>
			w.passkeys.remove(other.id, robin.passkeyId, by, { keepOne: false }),
		).toThrow(/no such passkey/);
		w.passkeys.remove(robin.personId, robin.passkeyId, by, { keepOne: false });
		expect(rows(w)).toEqual([]);
		await expect(w.signIn(robin.device)).resolves.toBeNull();
	});

	test("without the base domain nothing works", async () => {
		const w = world();
		const robin = w.invite();
		const none = createGuestPasskeys(w.db, {
			now: () => T0,
			rpId: () => null,
			origin: () => null,
		});
		await expect(none.registrationOptions(robin.id)).rejects.toThrow();
		await expect(none.signInOptions()).rejects.toThrow();
	});
});
