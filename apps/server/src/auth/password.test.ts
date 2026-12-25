import { hash } from "@node-rs/argon2";
import { describe, expect, test } from "vitest";
import { COMMON_PASSWORDS } from "./common-passwords.js";
import {
	hashPassword,
	MIN_PASSWORD_LENGTH,
	passwordProblem,
	verifyPassword,
} from "./password.js";

const COMPOSED = "Grüße aus der Küche".normalize("NFC");
const DECOMPOSED = COMPOSED.normalize("NFD");

describe("a new password", () => {
	test("is long enough and not one of the common ones", () => {
		expect(COMMON_PASSWORDS.size).toBeGreaterThan(400);
		for (const entry of COMMON_PASSWORDS) {
			expect(entry.length).toBeGreaterThanOrEqual(MIN_PASSWORD_LENGTH);
			expect(entry).toBe(entry.toLowerCase().normalize("NFC"));
		}
		const [first = ""] = COMMON_PASSWORDS;
		for (const common of [first, first.toUpperCase()])
			expect(passwordProblem(common)).toMatch(/common/);
		expect(passwordProblem("short")).toMatch(/at least 12/);
		expect(passwordProblem("a horse that reads books")).toBeNull();
	});

	test("is counted by its characters however they were typed", () => {
		// twelve letters typed as twenty four code points, and eleven as twenty two
		expect(passwordProblem("äöüäöüäöüäöü".normalize("NFD"))).toBeNull();
		expect(passwordProblem("äöüäöüäöüäö".normalize("NFD"))).toMatch(
			/at least 12/,
		);
	});
});

describe("checking a password", () => {
	test("one typed composed or decomposed is the same", async () => {
		expect(COMPOSED).not.toBe(DECOMPOSED);
		for (const set of [COMPOSED, DECOMPOSED]) {
			const stored = await hashPassword(set);
			expect(await verifyPassword(stored, COMPOSED)).toBe(true);
			expect(await verifyPassword(stored, DECOMPOSED)).toBe(true);
		}
		expect(
			await verifyPassword(await hashPassword(COMPOSED), "Grusse aus"),
		).toBe(false);
	});

	test("one stored in the form it is typed in signs in too", async () => {
		const stored = await hash(DECOMPOSED, {
			algorithm: 2,
			memoryCost: 19456,
			timeCost: 2,
			parallelism: 1,
		});
		expect(await verifyPassword(stored, DECOMPOSED)).toBe(true);
		expect(await verifyPassword("not a hash", DECOMPOSED)).toBe(false);
	});
});
