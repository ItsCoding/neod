import { describe, expect, it } from "vitest";
import {
	chosenKey,
	firstStartError,
	firstStartInput,
	keyChoice,
	keyError,
	NO_KEY,
	PASTE,
	passwordError,
	signInText,
	userError,
} from "./first-start";

const PUBLIC_KEY = `ssh-ed25519 ${btoa(`\0\0\0\x0bssh-ed25519\0\0\0 ${"k".repeat(32)}`)}`;
const KEYS = [
	{ name: "spare", publicKey: `${PUBLIC_KEY} spare`, isDefault: false },
	{ name: "neod", publicKey: `${PUBLIC_KEY} neod`, isDefault: true },
];
const given = (over: object = {}) => ({
	user: "demo",
	keyFrom: null,
	pastedKey: "",
	guestAgent: true,
	...over,
});

describe("the key", () => {
	it("is neod's default one until another is chosen, and one to paste where neod keeps none", () => {
		expect(keyChoice(given(), KEYS)).toBe("neod");
		expect(keyChoice(given({ keyFrom: "spare" }), KEYS)).toBe("spare");
		// deleted meanwhile
		expect(keyChoice(given({ keyFrom: "gone" }), KEYS)).toBe("neod");
		expect(keyChoice(given(), [])).toBe(PASTE);
		expect(chosenKey(given(), KEYS)).toBe(`${PUBLIC_KEY} neod`);
		expect(chosenKey(given({ keyFrom: NO_KEY }), KEYS)).toBe("");
	});

	it("is refused when it is private or no key, in words of their own", () => {
		expect(keyError(PUBLIC_KEY)).toBeNull();
		expect(keyError("-----BEGIN OPENSSH PRIVATE KEY-----")).toContain(
			"private key",
		);
		expect(keyError("ssh-ed25519 AAAA")).toContain("not a public SSH key");
	});
});

describe("what is missing", () => {
	it.each([
		[given({ user: "" }), KEYS, "", /Enter the name/],
		[given({ user: "root" }), KEYS, "", /root is not possible/],
		[given({ user: "Demo" }), KEYS, "", /lowercase/],
		[given({ keyFrom: NO_KEY }), KEYS, "", /nobody can sign in/],
		[given(), [], "", /nobody can sign in/],
		[given({ keyFrom: PASTE, pastedKey: "x" }), KEYS, "", /not a public/],
		[given(), KEYS, "short", /at least 8/],
	])("%j", (state, keys, password, message) => {
		expect(firstStartError(state, keys, password)).toMatch(message);
	});

	it("is nothing with a key, a password, or both", () => {
		expect(firstStartError(given(), KEYS, "")).toBeNull();
		expect(firstStartError(given(), KEYS, "long enough")).toBeNull();
		expect(
			firstStartError(given({ keyFrom: NO_KEY }), KEYS, "long enough"),
		).toBeNull();
		expect(userError("a_b-1")).toBeNull();
		expect(passwordError("x".repeat(129))).toContain("too long");
	});
});

it("sends only what was given", () => {
	expect(firstStartInput(given(), KEYS, "")).toEqual({
		user: "demo",
		sshKey: `${PUBLIC_KEY} neod`,
		guestAgent: true,
	});
	expect(
		firstStartInput(given({ keyFrom: NO_KEY }), KEYS, "long enough"),
	).toEqual({ user: "demo", password: "long enough", guestAgent: true });
});

it("says how one signs in, as the server sets it up", () => {
	expect(signInText("demo", true, false)).toContain("no password");
	expect(signInText("demo", true, true)).toContain("console and for sudo");
	expect(signInText("demo", false, true)).toContain("over SSH with the pass");
	expect(signInText("", false, false)).toContain("nobody");
});
