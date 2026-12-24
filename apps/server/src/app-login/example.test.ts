import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath, pathToFileURL } from "node:url";
import { type JSONWebKeySet, type JWTPayload, SignJWT } from "jose";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { SecretStore } from "../secrets/store.js";
import { createPassKeys, KEYS_PATH } from "./keys.js";
import { signPass } from "./pass.js";

// The check an app is given (`apps/server/examples/app-login/check-pass.mjs`) against passes as neod makes them, and the
// copy of it in the docs.

const EXAMPLE = fileURLToPath(
	new URL("../../examples/app-login/check-pass.mjs", import.meta.url),
);
const DOCS = fileURLToPath(
	new URL("../../../../docs/app-login.md", import.meta.url),
);

const { createPassCheck } = (await import(pathToFileURL(EXAMPLE).href)) as {
	createPassCheck(options: {
		issuer: string;
		audience: string;
		keys?: JSONWebKeySet;
	}): (token: string | undefined) => Promise<JWTPayload>;
};

const ISSUER = "https://login.lab.example.net";
const APP = "0123456789abcdef0123456789abcdef";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

function neod() {
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	runMigrations(db);
	const keys = createPassKeys(
		db,
		new SecretStore(db, randomBytes(32)),
		Date.now,
	);
	const pass = async (issuer = ISSUER, audience = APP) => {
		const key = await keys.signing();
		if (!key) throw new Error("no signing key");
		return signPass(key, {
			person: {
				id: "00112233445566778899aabbccddeeff",
				shortName: "sam",
				email: "sam@example.com",
				name: "Sam",
				groups: ["owner"],
			},
			issuer,
			audience,
			now: Date.now(),
		});
	};
	return { keys, pass };
}

describe("the example check", () => {
	test("the example accepts a pass for its app", async () => {
		const n = neod();
		const pass = await n.pass();
		const check = createPassCheck({
			issuer: ISSUER,
			audience: APP,
			keys: n.keys.published(),
		});
		await expect(check(pass)).resolves.toMatchObject({
			preferred_username: "sam",
		});
	});

	test("the example refuses a pass made for another app", async () => {
		const n = neod();
		const pass = await n.pass(ISSUER, "fedcba9876543210fedcba9876543210");
		const check = createPassCheck({
			issuer: ISSUER,
			audience: APP,
			keys: n.keys.published(),
		});
		await expect(check(pass)).rejects.toMatchObject({ claim: "aud" });
	});

	test("the example refuses a missing pass and one of another issuer", async () => {
		const n = neod();
		const other = await n.pass("https://login.other.example.net");
		const check = createPassCheck({
			issuer: ISSUER,
			audience: APP,
			keys: n.keys.published(),
		});
		await expect(check(undefined)).rejects.toThrow("no pass");
		await expect(check(other)).rejects.toMatchObject({ claim: "iss" });
		// and it cannot be set up so that it would not ask
		expect(() => createPassCheck({ issuer: ISSUER, audience: "" })).toThrow();
		expect(() => createPassCheck({ issuer: "", audience: APP })).toThrow();
	});

	/** A token with every claim of a good pass, signed as `alg` and `typ` say. */
	const forged = async (
		n: ReturnType<typeof neod>,
		header: { alg: string; typ: string },
	) => {
		const signing = await n.keys.signing();
		if (!signing) throw new Error("no signing key");
		// what anybody can read off the list, taken as a shared secret
		const published = new TextEncoder().encode(
			JSON.stringify(n.keys.published().keys[0]),
		);
		return new SignJWT({ preferred_username: "sam" })
			.setProtectedHeader({ ...header, kid: signing.kid })
			.setIssuer(ISSUER)
			.setAudience([APP])
			.setSubject("00112233445566778899aabbccddeeff")
			.setIssuedAt()
			.setExpirationTime("5m")
			.sign(header.alg === "HS256" ? published : signing.key);
	};

	test("the example refuses a token that is no pass, also one signed with neod's key", async () => {
		const n = neod();
		// the first key, before the list is taken
		await n.keys.signing();
		const check = createPassCheck({
			issuer: ISSUER,
			audience: APP,
			keys: n.keys.published(),
		});
		await expect(
			check(await forged(n, { alg: "ES256", typ: "JWT" })),
		).rejects.toMatchObject({ claim: "typ" });
		await expect(
			check(await forged(n, { alg: "HS256", typ: "neod-app+jwt" })),
		).rejects.toMatchObject({ code: "ERR_JOSE_ALG_NOT_ALLOWED" });
		// the same token made as neod makes it is taken, so the two above were refused for what they are
		await expect(
			check(await forged(n, { alg: "ES256", typ: "neod-app+jwt" })),
		).resolves.toMatchObject({ preferred_username: "sam" });
	});

	test("the example fetches the list from the sign-in address", async () => {
		const n = neod();
		const asked: string[] = [];
		const server = createServer((request, response) => {
			asked.push(request.url ?? "");
			response.writeHead(200, { "content-type": "application/json" });
			response.end(JSON.stringify(n.keys.published()));
		});
		await new Promise<void>((resolve) =>
			server.listen(0, "127.0.0.1", resolve),
		);
		cleanup.push(() => server.close());
		const issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		const pass = await n.pass(issuer);
		const check = createPassCheck({ issuer, audience: APP });
		await check(pass);
		await check(pass);
		expect(asked).toEqual([KEYS_PATH]);
	});

	test("the docs show the example as it is", () => {
		expect(readFileSync(DOCS, "utf8")).toContain(
			readFileSync(EXAMPLE, "utf8"),
		);
	});
});
