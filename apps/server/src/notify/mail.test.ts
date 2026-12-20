import { describe, expect, test } from "vitest";
import {
	buildMessage,
	dotStuff,
	encodeQuotedPrintable,
	encodeSubject,
	MailError,
} from "./mail.js";

describe("encodeSubject", () => {
	test("plain ASCII stays as it is", () => {
		expect(encodeSubject("The backup of Photos failed")).toBe(
			"The backup of Photos failed",
		);
	});
	test("non-ASCII becomes RFC 2047 words of at most 75 characters", () => {
		const subject = `Die Sicherung von Fotos schlug fehl äöü ${"ß".repeat(60)}`;
		const encoded = encodeSubject(subject);
		const words = encoded.split("\r\n ");
		expect(words.length).toBeGreaterThan(1);
		for (const w of words) {
			expect(w).toMatch(/^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/);
			expect(w.length).toBeLessThanOrEqual(75);
		}
		const decoded = words
			.map((w) =>
				Buffer.from(w.slice("=?UTF-8?B?".length, -2), "base64").toString(),
			)
			.join("");
		expect(decoded).toBe(subject);
	});
	test("a word never splits a character", () => {
		const encoded = encodeSubject("é".repeat(100));
		for (const w of encoded.split("\r\n ")) {
			const text = Buffer.from(
				w.slice("=?UTF-8?B?".length, -2),
				"base64",
			).toString();
			expect(text).not.toContain("�");
		}
	});
	test("refuses CR, LF, NUL and empty or very long subjects", () => {
		for (const s of ["a\r\nBcc: x@y.z", "a\nb", "a\rb", "a\0b", "  ", ""])
			expect(() => encodeSubject(s)).toThrow(MailError);
		expect(() => encodeSubject("x".repeat(301))).toThrow(MailError);
	});
});

describe("encodeQuotedPrintable", () => {
	test("escapes =, non-ASCII and trailing white space; CRLF between lines", () => {
		expect(encodeQuotedPrintable("a=b\nä \nend")).toBe(
			"a=3Db\r\n=C3=A4=20\r\nend",
		);
	});
	test("soft-breaks long lines at 76 characters without splitting an escape", () => {
		const out = encodeQuotedPrintable(`${"ä".repeat(60)}\n${"x".repeat(200)}`);
		for (const line of out.split("\r\n"))
			expect(line.length).toBeLessThanOrEqual(76);
		const unfolded = out.replace(/=\r\n/g, "");
		expect(unfolded).toBe(`${"=C3=A4".repeat(60)}\r\n${"x".repeat(200)}`);
	});
	test("round-trips through a decoder", () => {
		const text = "Zeile eins\nZeile zwei: größer = besser\n\n.dot line\n";
		const out = encodeQuotedPrintable(text);
		const decoded = Buffer.from(
			out
				.replace(/=\r\n/g, "")
				.replace(/\r\n/g, "\n")
				.replace(/=([0-9A-F]{2})/g, (_, h: string) =>
					String.fromCharCode(Number.parseInt(h, 16)),
				),
			"latin1",
		).toString("utf8");
		expect(decoded).toBe(text);
	});
});

describe("dotStuff", () => {
	test("doubles a leading dot on every line, also the first, and ends with the dot line", () => {
		expect(dotStuff(".a\r\nb\r\n.\r\n..c\r\n")).toBe(
			"..a\r\nb\r\n..\r\n...c\r\n.\r\n",
		);
	});
	test("a message without a final CRLF still ends correctly", () => {
		expect(dotStuff("a")).toBe("a\r\n.\r\n");
	});
});

describe("buildMessage", () => {
	const base = {
		from: "neo@example.org",
		to: ["a@example.org", "b@example.org"],
		subject: "Backup failed",
		text: "Line one\n.\nLine three",
		now: Date.UTC(2026, 11, 15, 10, 0, 0),
	};
	test("has the headers, a blank line and a quoted-printable body", () => {
		const message = buildMessage(base);
		const [head, body] = message.split("\r\n\r\n");
		expect(head).toContain("From: neo@example.org");
		expect(head).toContain("To: a@example.org, b@example.org");
		expect(head).toContain("Subject: Backup failed");
		expect(head).toContain("Date: Tue, 15 Dec 2026 10:00:00 GMT");
		expect(head).toMatch(/Message-ID: <[0-9a-f-]+@example\.org>/);
		expect(head).toContain("Content-Type: text/plain; charset=UTF-8");
		expect(head).toContain("Content-Transfer-Encoding: quoted-printable");
		expect(body).toBe("Line one\r\n.\r\nLine three\r\n");
	});
	test("refuses CR or LF in an address (header injection) and a missing recipient", () => {
		expect(() =>
			buildMessage({ ...base, from: "a@example.org\r\nBcc: x@y.z" }),
		).toThrow(MailError);
		expect(() =>
			buildMessage({ ...base, to: ["a@example.org\nBcc: x@y.z"] }),
		).toThrow(MailError);
		expect(() => buildMessage({ ...base, to: [] })).toThrow(MailError);
		expect(() => buildMessage({ ...base, subject: "x\r\nBcc: y@z.a" })).toThrow(
			MailError,
		);
	});
	test("refuses a body over the limit", () => {
		expect(() => buildMessage({ ...base, text: "x".repeat(100_001) })).toThrow(
			MailError,
		);
	});
});
