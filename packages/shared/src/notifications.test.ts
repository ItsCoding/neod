import { describe, expect, test } from "vitest";
import { claudeFailedText } from "./claude-view.js";
import {
	MailAddress,
	NOTIFICATION_EVENT_LABEL,
	NOTIFICATION_GROUPS,
	NotificationEvent,
	NotificationHref,
	PushEndpoint,
	SmtpInput,
	SmtpPassword,
} from "./notifications.js";

const smtp = {
	host: "mail.example.org",
	port: 587,
	security: "starttls",
	user: "neo",
	from: "neo@example.org",
	to: ["owner@example.org"],
} as const;

describe("MailAddress", () => {
	test.each(["owner@example.org", "a.b+c@mail.example.org", "x@localhost"])(
		"accepts %s",
		(v) => expect(MailAddress.safeParse(v).success).toBe(true),
	);
	test.each([
		"owner@example.org\r\nBcc: x@y.z",
		"owner@example.org\nRCPT TO:<x@y.z>",
		"Owner <owner@example.org>",
		"owner@@example.org",
		"owner@exa mple.org",
		"owner",
		'"x"@example.org',
		"a@b>\r\n",
	])("refuses %j", (v) => expect(MailAddress.safeParse(v).success).toBe(false));
});

describe("SmtpInput", () => {
	test("accepts a full form and at most five recipients", () => {
		expect(SmtpInput.safeParse(smtp).success).toBe(true);
		const six = Array.from({ length: 6 }, (_, i) => `a${i}@example.org`);
		expect(SmtpInput.safeParse({ ...smtp, to: six }).success).toBe(false);
		expect(SmtpInput.safeParse({ ...smtp, to: [] }).success).toBe(false);
	});
	test("refuses a host with a space, a URL or a line break, and unknown fields", () => {
		for (const host of ["a b", "https://x", "x\r\ny", ""])
			expect(SmtpInput.safeParse({ ...smtp, host }).success).toBe(false);
		expect(SmtpInput.safeParse({ ...smtp, extra: 1 }).success).toBe(false);
		expect(SmtpInput.safeParse({ ...smtp, security: "ssl" }).success).toBe(
			false,
		);
		expect(SmtpInput.safeParse({ ...smtp, port: 0 }).success).toBe(false);
	});
	test("a user with a control character is refused", () => {
		expect(SmtpInput.safeParse({ ...smtp, user: "a\r\nb" }).success).toBe(
			false,
		);
	});
});

describe("SmtpPassword", () => {
	test("allows spaces, refuses CR, LF and NUL", () => {
		expect(SmtpPassword.safeParse("a b c").success).toBe(true);
		for (const v of ["a\rb", "a\nb", "a\0b"])
			expect(SmtpPassword.safeParse(v).success).toBe(false);
	});
});

describe("PushEndpoint and NotificationHref", () => {
	test("endpoint is a web address (https and the push services are the server's allowlist)", () => {
		expect(
			PushEndpoint.safeParse("https://fcm.googleapis.com/fcm/send/abc").success,
		).toBe(true);
		for (const bad of [
			"ftp://fcm.googleapis.com/x",
			"javascript:alert(1)",
			"file:///etc/passwd",
		])
			expect(PushEndpoint.safeParse(bad).success, bad).toBe(false);
		expect(PushEndpoint.safeParse("not a url at all").success).toBe(false);
	});
	test("a click target is a path of the panel", () => {
		expect(NotificationHref.safeParse("/backups/item/stack-1").success).toBe(
			true,
		);
		for (const v of [
			"//evil.example",
			"https://evil.example",
			"/\\evil",
			"backups",
			"/a b",
		])
			expect(NotificationHref.safeParse(v).success).toBe(false);
	});
});

describe("NOTIFICATION_GROUPS", () => {
	test("groups the kinds so the backup card shows only backup events", () => {
		expect(
			NOTIFICATION_GROUPS.backups.some((e) => e.startsWith("claude.")),
		).toBe(false);
		expect(NOTIFICATION_GROUPS.backups).toContain("icloud.starting");
		expect(NOTIFICATION_GROUPS.backups).not.toContain("drop.downloaded");
		expect(NOTIFICATION_GROUPS.claude).toEqual([
			"claude.approval",
			"claude.waiting",
			"claude.finished",
			"claude.failed",
		]);
		expect(NOTIFICATION_GROUPS.system).toEqual(["service.down"]);
		expect(Object.values(NOTIFICATION_GROUPS).flat().sort()).toEqual(
			[...NotificationEvent.options].sort(),
		);
	});

	test("every kind has a label with a title and a hint", () => {
		for (const kind of NotificationEvent.options) {
			expect(NOTIFICATION_EVENT_LABEL[kind].title).not.toBe("");
			expect(NOTIFICATION_EVENT_LABEL[kind].hint).not.toBe("");
		}
		expect(NOTIFICATION_EVENT_LABEL["claude.waiting"].title).toBe(
			"Claude Code waits for you",
		);
	});
});

describe("claudeFailedText", () => {
	test("says the reason in plain words and falls back to error", () => {
		expect(claudeFailedText("rate_limit")).toBe("rate limit");
		expect(claudeFailedText("max_output_tokens")).toBe("output limit reached");
		expect(claudeFailedText("something new")).toBe("error");
	});
});
