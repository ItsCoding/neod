import { describe, expect, test } from "vitest";
import {
	FirstStartInput,
	FirstStartKeyInput,
	FirstStartUser,
	SshPublicKey,
} from "./first-start.js";

/** A key line whose inside says `inner` as its type. */
const keyLine = (type: string, inner = type, comment = "") => {
	const head = String.fromCharCode(0, 0, 0, inner.length) + inner;
	return `${type} ${btoa(head + "k".repeat(36))}${comment ? ` ${comment}` : ""}`;
};
const KEY = keyLine("ssh-ed25519", "ssh-ed25519", "user@laptop");

describe("the user of a new system", () => {
	test.each(["user", "_svc", "a-b_c9", "a".repeat(32)])("%s", (name) => {
		expect(FirstStartUser.parse(name)).toBe(name);
	});
	test.each([
		"root",
		"",
		"9a",
		"-a",
		"User",
		"a b",
		"a\nroot",
		"a:b",
		"a".repeat(33),
		"{{ name }}",
	])("not %j", (name) => {
		expect(FirstStartUser.safeParse(name).success).toBe(false);
	});
});

describe("a public key", () => {
	test.each([
		KEY,
		keyLine("ssh-rsa"),
		keyLine("ecdsa-sha2-nistp256"),
		keyLine("sk-ssh-ed25519@openssh.com"),
		` ${KEY}\n`,
	])("%#", (line) => {
		expect(SshPublicKey.parse(line)).toBe(line.trim());
	});
	test.each([
		["another type inside", keyLine("ssh-ed25519", "ssh-rsa")],
		["an old type", keyLine("ssh-dss")],
		["options in front", `command="sh" ${KEY}`],
		["two lines", `${KEY}\n${KEY}`],
		["a line end and a setting", `${KEY}\nruncmd: [reboot]`],
		["a tab", KEY.replace(" ", "\t")],
		["no base64", "ssh-ed25519 !!!!!!!!!!!!!!!!!!!!"],
		["a private key", "-----BEGIN OPENSSH PRIVATE KEY-----"],
		["nothing", ""],
	])("not %s", (_what, line) => {
		expect(SshPublicKey.safeParse(line).success).toBe(false);
	});
});

describe("what a new system is given", () => {
	test("a key, a password or both; the agent is installed unless said otherwise", () => {
		expect(FirstStartInput.parse({ user: "user", sshKey: KEY })).toEqual({
			user: "user",
			sshKey: KEY,
			guestAgent: true,
		});
		expect(
			FirstStartInput.safeParse({ user: "user", password: "long enough" })
				.success,
		).toBe(true);
		expect(FirstStartInput.safeParse({ user: "user" }).success).toBe(false);
	});

	test.each([
		"short",
		"with\nline end",
		"a".repeat(129),
		`${"\u{1f511}".repeat(64)}a`,
		"tab\there now",
	])("not the password %j, and the refusal does not repeat it", (password) => {
		const parsed = FirstStartInput.safeParse({ user: "user", password });
		expect(parsed.success).toBe(false);
		expect(JSON.stringify(parsed.error?.issues)).not.toContain(
			JSON.stringify(password).slice(1, -1),
		);
	});

	test("a tool has no place for a password", () => {
		expect(
			FirstStartKeyInput.safeParse({
				user: "user",
				sshKey: KEY,
				password: "long enough",
			}).success,
		).toBe(false);
	});
});
