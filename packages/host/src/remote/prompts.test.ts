import { describe, expect, test } from "vitest";
import { classifyPrompt, type PromptKind, questionOf } from "./prompts.js";

// Which of ssh's questions neod answers with the saved password (design D5b). The forms are those of OpenSSH: `userauth_passwd`
// builds `user@host's password: `, `input_userauth_info_req` shows the server's text as `(user@host) text`, and ssh writes the
// host in lower case. Everything that is not a plain password question of this hop is refused.

const NAS = { user: "user", address: "NAS-01.example.com" };
const V6 = { user: "user", address: "FE80::1A2B" };

const table: [string, { user: string; address: string }, PromptKind][] = [
	// the password method's own prompt
	["user@nas-01.example.com's password: ", NAS, "password"],
	["user@NAS-01.example.com's password: ", NAS, "password"],
	["user@fe80::1a2b's password: ", V6, "password"],
	[
		"new@10.0.0.2's password: ",
		{ user: "new", address: "10.0.0.2" },
		"password",
	],
	[
		"token@10.0.0.2's password: ",
		{ user: "token", address: "10.0.0.2" },
		"password",
	],
	// keyboard-interactive, the plain questions
	["(user@nas-01.example.com) Password: ", NAS, "password"],
	["(user@nas-01.example.com) Password:", NAS, "password"],
	["(user@nas-01.example.com) password : ", NAS, "password"],
	["(user@nas-01.example.com)  PASSWORD:  ", NAS, "password"],
	["(user@nas-01.example.com) user's password: ", NAS, "password"],
	["(user@nas-01.example.com) Password for user: ", NAS, "password"],
	["(user@fe80::1a2b) Password: ", V6, "password"],
	[
		"(new@10.0.0.2) Password for new: ",
		{ user: "new", address: "10.0.0.2" },
		"password",
	],
	// not this hop's: another user, another host, another case of the user
	["jumper@bastion.example.com's password: ", NAS, "other"],
	["(jumper@bastion.example.com) Password: ", NAS, "other"],
	["User@nas-01.example.com's password: ", NAS, "other"],
	["user@nas-02.example.com's password: ", NAS, "other"],
	["(user@nas-01.example.com) admin's password: ", NAS, "other"],
	["(user@nas-01.example.com) Password for User: ", NAS, "other"],
	["user@nas-01.example.com's password: and more", NAS, "other"],
	["user@nas-01.example.com's password: \nPassword:", NAS, "other"],
	["(user@nas-01.example.com) Password: \nVerification code: ", NAS, "otp"],
	// a server cannot fake ssh's own prompt through keyboard-interactive: ssh puts its own prefix before the server's text
	[
		"(user@nas-01.example.com) user@nas-01.example.com's password: ",
		NAS,
		"other",
	],
	["Password: ", NAS, "other"],
	// one-time codes
	["(user@nas-01.example.com) Verification code: ", NAS, "otp"],
	[
		"(user@nas-01.example.com) One-time password (OATH) for `user': ",
		NAS,
		"otp",
	],
	["(user@nas-01.example.com) OTP: ", NAS, "otp"],
	["(user@nas-01.example.com) Passcode or option (1-3): ", NAS, "otp"],
	["(user@nas-01.example.com) Token: ", NAS, "otp"],
	["(user@nas-01.example.com) Duo two-factor login for user", NAS, "otp"],
	["(user@nas-01.example.com) Google Authenticator: ", NAS, "otp"],
	// a change of the password
	["Enter user@nas-01.example.com's old password: ", NAS, "change"],
	["Enter user@nas-01.example.com's new password: ", NAS, "change"],
	["Retype user@nas-01.example.com's new password: ", NAS, "change"],
	["(user@nas-01.example.com) Current password: ", NAS, "change"],
	["(user@nas-01.example.com) (current) UNIX password: ", NAS, "change"],
	["(user@nas-01.example.com) New password: ", NAS, "change"],
	["(user@nas-01.example.com) Your password has expired.", NAS, "change"],
	// the user's name is no code word
	[
		"Enter duo@10.0.0.2's old password: ",
		{ user: "duo", address: "10.0.0.2" },
		"change",
	],
	// anything else
	["Enter passphrase for key '/home/user/.ssh/id_ed25519': ", NAS, "other"],
	[
		"Are you sure you want to continue connecting (yes/no/[fingerprint])? ",
		NAS,
		"other",
	],
	["(user@nas-01.example.com) Favourite colour? ", NAS, "other"],
	["(user@nas-01.example.com) ", NAS, "other"],
	["", NAS, "other"],
];

describe("classifyPrompt", () => {
	test.each(table)("%j for %o is %s", (prompt, hop, kind) => {
		expect(classifyPrompt(prompt, hop)).toBe(kind);
	});

	test("the table holds what the rules were checked with", () => {
		expect(table.length).toBeGreaterThanOrEqual(30);
	});
});

describe("questionOf", () => {
	test("the server's own text, without ssh's prefix, printable and at most 80 characters", () => {
		expect(
			questionOf("(user@nas-01.example.com) Favourite colour? ", NAS),
		).toBe("Favourite colour?");
		expect(
			questionOf("(user@nas-01.example.com) a\u001b[2Jb\nc\u00fc", NAS),
		).toBe("a?[2Jb?c?");
		expect(
			questionOf(`(user@nas-01.example.com) ${"x".repeat(200)}`, NAS),
		).toHaveLength(80);
		expect(questionOf("Enter passphrase: ", NAS)).toBe("Enter passphrase:");
	});
});
