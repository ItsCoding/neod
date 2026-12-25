import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, test } from "vitest";
import { setGatewayNames } from "../../../test/signin.js";
import { createSoftAuthenticator } from "../../../test/webauthn.js";
import { createPasskeys } from "../../auth/passkeys.js";
import { runMigrations } from "../../db/migrate.js";
import { openDb } from "../../db/open.js";
import { appPasskey, appPerson, owner, passkey } from "../../db/schema.js";
import { SecretStore } from "../../secrets/store.js";
import { createGuestPasskeys } from "../guest-passkeys.js";
import { createGuests } from "../guests.js";
import { createOidcClients } from "./clients.js";
import {
	CHALLENGE_TTL_MS,
	CHALLENGES_MAX,
	createPublicPasskeys,
} from "./passkeys.js";
import { createRecords } from "./records.js";

const T0 = 1_800_000_000_000;
const RP = "example.net";
const HOME = "https://login.lab.example.net";
const PANEL = "https://neo.lab.example.net";
const OUTSIDE = "https://signin.example.net";
const SIBLING = "https://immich.lab.example.net";
const by = { actor: "owner" };

type Device = ReturnType<typeof createSoftAuthenticator>;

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
	const sam = db
		.select()
		.from(appPerson)
		.where(eq(appPerson.kind, "owner"))
		.get()?.id as string;
	const clock = { now: T0 };
	const now = () => clock.now;
	const clients = createOidcClients(
		db,
		new SecretStore(db, randomBytes(32), now),
		now,
		createRecords(db, now),
	);
	const app = clients.add(
		{ name: "Photos", redirectUris: ["https://app.example.com/callback"] },
		by,
	).id;
	const guests = createGuests(db, now);
	const at = (origin: string) => ({
		now,
		rpId: () => RP,
		origin: () => origin,
	});
	const home = createGuestPasskeys(db, at(HOME));
	/** The panel's side of an outside passkey of the owner. */
	const panel = createGuestPasskeys(db, {
		...at(PANEL),
		kinds: ["owner"],
	});
	let refused = 0;
	const outside = createPublicPasskeys(db, {
		now,
		rpId: () => RP,
		origin: () => OUTSIDE,
		clients,
		refused: () => {
			refused += 1;
		},
	});

	/** A guest with a passkey made at home, given the app. */
	const guest = async (shortName = "robin") => {
		const made = guests.add(
			{ name: shortName, email: `${shortName}@example.com`, shortName },
			by,
		);
		const open = guests.invitation(made.secret);
		if (!open || "closed" in open) throw new Error("no invitation");
		const device = createSoftAuthenticator();
		const options = await home.registrationOptions(made.id);
		const { passkeyId } = await home.register(
			open.inviteId,
			"Phone",
			options.challenge,
			device.register(options, { origin: HOME }),
		);
		clients.give(app, made.id, by);
		return { id: made.id, device, passkeyId };
	};
	const ownerKey = async () => {
		const device = createSoftAuthenticator();
		const options = await panel.registrationOptions(sam);
		const { passkeyId } = await panel.registerOwner(
			"Laptop",
			options.challenge,
			device.register(options, { origin: PANEL }),
		);
		return { device, passkeyId };
	};
	let flows = 0;
	const flow = () => `flow-${++flows}`;
	/** One whole sign-in on the public pages. */
	const signIn = async (
		device: Device,
		answer: Partial<Parameters<Device["assert"]>[1]> = {},
		client = app,
	) => {
		const interaction = flow();
		const options = await outside.options(interaction);
		return outside.verify({
			interaction,
			client,
			response: device.assert(options as never, {
				origin: OUTSIDE,
				...answer,
			}) as never,
		});
	};
	const person = (change: Partial<typeof appPerson.$inferInsert>, id: string) =>
		db.update(appPerson).set(change).where(eq(appPerson.id, id)).run();
	return {
		db,
		clock,
		clients,
		app,
		sam,
		guests,
		home,
		panel,
		outside,
		guest,
		ownerKey,
		signIn,
		flow,
		person,
		refused: () => refused,
	};
}

describe("passkeys from outside", () => {
	test("a guest's passkey made at home signs in from outside, and it is kept that it came from the Internet", async () => {
		const w = world();
		const robin = await w.guest();
		await expect(w.signIn(robin.device)).resolves.toEqual({ sub: robin.id });
		expect(
			w.db
				.select()
				.from(appPasskey)
				.where(eq(appPasskey.id, robin.passkeyId))
				.get()?.lastUsedNetwork,
		).toBe("internet");
	});

	test("the options ask for user verification, name no credential and the gateway's base domain", async () => {
		const w = world();
		await expect(w.outside.options(w.flow())).resolves.toMatchObject({
			rpId: RP,
			userVerification: "required",
			allowCredentials: [],
		});
	});

	test("an answer from another origin under the base domain is refused", async () => {
		const w = world();
		const robin = await w.guest();
		for (const origin of [SIBLING, HOME, PANEL])
			await expect(w.signIn(robin.device, { origin })).resolves.toEqual({
				reason: "passkey",
			});
	});

	test("a challenge works once, only for its interaction and only for five minutes", async () => {
		const w = world();
		const robin = await w.guest();
		const options = await w.outside.options("one");
		const response = robin.device.assert(options as never, {
			origin: OUTSIDE,
		}) as never;
		const ask = (interaction: string) =>
			w.outside.verify({ interaction, client: w.app, response });
		await expect(ask("two")).resolves.toEqual({ reason: "passkey" });
		await expect(ask("one")).resolves.toEqual({ sub: robin.id });
		await expect(ask("one")).resolves.toEqual({ reason: "passkey" });

		const late = await w.outside.options("late");
		w.clock.now += CHALLENGE_TTL_MS;
		await expect(
			w.outside.verify({
				interaction: "late",
				client: w.app,
				response: robin.device.assert(late as never, {
					origin: OUTSIDE,
				}) as never,
			}),
		).resolves.toEqual({ reason: "passkey" });
	});

	test("the oldest challenge goes when too many are open", async () => {
		const w = world();
		const robin = await w.guest();
		const first = await w.outside.options("first");
		for (let n = 0; n < CHALLENGES_MAX; n += 1)
			await w.outside.options(`more-${n}`);
		await expect(
			w.outside.verify({
				interaction: "first",
				client: w.app,
				response: robin.device.assert(first as never, {
					origin: OUTSIDE,
				}) as never,
			}),
		).resolves.toEqual({ reason: "passkey" });
	});

	test("every refusal is counted, a sign-in is not", async () => {
		const w = world();
		const robin = await w.guest();
		await w.signIn(robin.device);
		expect(w.refused()).toBe(0);
		await w.signIn(robin.device, { uv: false });
		expect(w.refused()).toBe(1);
		w.clients.take(w.app, robin.id, by);
		await expect(w.signIn(robin.device)).resolves.toEqual({
			reason: "no-access",
		});
		expect(w.refused()).toBe(2);
	});

	test("no user verification, no sign-in", async () => {
		const w = world();
		const robin = await w.guest();
		await expect(w.signIn(robin.device, { uv: false })).resolves.toEqual({
			reason: "passkey",
		});
	});

	test("an answer that is no passkey answer is refused, not an error", async () => {
		const w = world();
		await w.outside.options("one");
		await expect(
			w.outside.verify({
				interaction: "one",
				client: w.app,
				response: { id: "x" } as never,
			}),
		).resolves.toEqual({ reason: "passkey" });
	});

	test("the owner signs in with the outside passkey, at every app", async () => {
		const w = world();
		const mine = await w.ownerKey();
		await expect(w.signIn(mine.device)).resolves.toEqual({ sub: w.sam });
	});

	test("the home sign-in host refuses the owner's outside passkey", async () => {
		const w = world();
		const mine = await w.ownerKey();
		const options = await w.home.signInOptions();
		await expect(
			w.home.signIn(
				options.challenge,
				mine.device.assert(options, { origin: HOME }),
				"lan",
			),
		).resolves.toBeNull();
		await expect(w.home.registrationOptions(w.sam)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(
			w.home.registerOwner("x", "y", {} as never),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(w.home.list(w.sam)).toEqual([]);
	});

	test("the panel refuses it, and the public part refuses a panel passkey", async () => {
		const w = world();
		const mine = await w.ownerKey();
		setGatewayNames(w.db, RP);
		expect(w.db.select().from(passkey).all()).toEqual([]);
		// the panel has a passkey of its own, or it asks for none at all
		const theirs = createSoftAuthenticator();
		w.db
			.insert(passkey)
			.values({
				id: "o1",
				credentialId: theirs.credentialId,
				publicKey: Buffer.from([1]),
				counter: 0,
				deviceType: "singleDevice",
				backedUp: false,
				rpId: RP,
				name: "Owner's",
				createdAt: 1,
			})
			.run();
		const panel = createPasskeys(w.db, {
			now: () => T0,
			totpEnabled: () => false,
		});
		const binding = {
			purpose: "login" as const,
			network: "lan" as const,
			ip: "192.168.1.5",
			origin: PANEL,
			allowedOrigins: [PANEL],
			sessionId: null,
		};
		const options = await panel.authenticationOptions(binding);
		await expect(
			panel.verifyAuthentication(
				binding,
				options.challenge,
				mine.device.assert(options, { origin: PANEL }),
			),
		).resolves.toEqual({ ok: false, reason: "unknown" });
		await expect(w.signIn(theirs, { userHandle: null })).resolves.toEqual({
			reason: "passkey",
		});
	});

	test("switched off, without the app, without e-mail: each its reason and nobody", async () => {
		const w = world();
		const robin = await w.guest();
		w.person({ state: "off" }, robin.id);
		await expect(w.signIn(robin.device)).resolves.toEqual({ reason: "off" });
		w.person({ state: "active", email: null }, robin.id);
		await expect(w.signIn(robin.device)).resolves.toEqual({
			reason: "no-email",
		});
		w.person({ email: "robin@example.com" }, robin.id);
		w.clients.take(w.app, robin.id, by);
		await expect(w.signIn(robin.device)).resolves.toEqual({
			reason: "no-access",
		});
		w.clients.give(w.app, robin.id, by);
		await expect(w.signIn(robin.device, {}, "unknown-app")).resolves.toEqual({
			reason: "no-access",
		});
		await expect(w.signIn(robin.device)).resolves.toEqual({ sub: robin.id });
		w.guests.remove(robin.id, by);
		await expect(w.signIn(robin.device)).resolves.toEqual({
			reason: "passkey",
		});
	});
});
