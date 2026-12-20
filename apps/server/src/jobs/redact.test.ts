import { describe, expect, test } from "vitest";
import { LineRedactor, redact, ValueRedactor } from "./redact.js";

const PEM = [
	"-----BEGIN OPENSSH PRIVATE KEY-----",
	"b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW",
	"QyNTUxOQAAACD0000000000000000000000000000000000000000000000AAAAAAAA",
	"-----END OPENSSH PRIVATE KEY-----",
].join("\n");

describe("redact", () => {
	test("a PEM block is replaced by [redacted]", () => {
		const out = redact(`before\n${PEM}\nafter`);
		expect(out).toBe("before\n[redacted]\nafter");
		expect(out).not.toContain("b3BlbnNz");
	});

	test("an unterminated PEM block is redacted to the end", () => {
		expect(redact(`x\n-----BEGIN RSA PRIVATE KEY-----\nMIIE`)).toBe(
			"x\n[redacted]",
		);
	});

	test("password and bearer values are redacted", () => {
		expect(redact("password=hunter2hunter2 ok")).toBe("password=[redacted] ok");
		expect(redact('{"token": "abcd1234efgh"}')).toBe('{"token": "[redacted]"}');
		expect(redact("secret: s3cr3t-value")).toBe("secret: [redacted]");
		expect(redact("passwd=abcdef")).toBe("passwd=[redacted]");
		expect(redact("Authorization: Bearer abcdefgh12345678")).toBe(
			"Authorization: [redacted]",
		);
		expect(redact("Authorization: Basic dXNlcjpwYXNz")).toBe(
			"Authorization: [redacted]",
		);
		expect(redact("curl -H 'x: Bearer abcdefgh12345678'")).toBe(
			"curl -H 'x: Bearer [redacted]'",
		);
	});

	test("URL userinfo is redacted", () => {
		expect(redact("fetch https://user:pw0rd@example.org/a.iso")).toBe(
			"fetch https://[redacted]@example.org/a.iso",
		);
	});

	test("ordinary text is unchanged", () => {
		for (const text of [
			"Copying the disk 42%",
			"https://example.org/debian-13.iso",
			"vol-create-as neo-vms dev-disk0.qcow2 64MiB",
			"the token count is 5",
			"user@host",
			"",
		]) {
			expect(redact(text)).toBe(text);
		}
	});

	test("a key that names a secret is redacted inside a longer name (final review 2, m-E)", () => {
		for (const [text, expected] of [
			["access_token=abcd1234efgh", "access_token=[redacted]"],
			["client_secret: s3cr3tvalue", "client_secret: [redacted]"],
			['{"tunnel_token":"eyJhbGciOi"}', '{"tunnel_token":"[redacted]"}'],
			["GIT_TOKEN_VALUE=ghp_abcdef123", "GIT_TOKEN_VALUE=[redacted]"],
			["token=abcd1234", "token=[redacted]"],
			[
				"password=hunter22 secret=topsecret1",
				"password=[redacted] secret=[redacted]",
			],
		] as const)
			expect(redact(text), text).toBe(expected);
	});

	test("a password with a slash or an at sign is redacted whole; a port is not taken for a password", () => {
		expect(redact("db postgres://app:ab/cd+ef@db.lan/app")).toBe(
			"db postgres://[redacted]@db.lan/app",
		);
		expect(redact("db postgres://app:p@ss@db.lan/app")).toBe(
			"db postgres://[redacted]@db.lan/app",
		);
		expect(redact("see https://registry.lan:443/@scope/pkg")).toBe(
			"see https://registry.lan:443/@scope/pkg",
		);
		expect(redact("see http://host:8080/x?u=a@b.c")).toBe(
			"see http://host:8080/x?u=a@b.c",
		);
	});

	test("a token as the whole userinfo of a URL is redacted", () => {
		expect(redact("clone https://ghp_abcdef123456@github.com/x/y.git")).toBe(
			"clone https://[redacted]@github.com/x/y.git",
		);
		expect(redact("see https://user@example.org/")).toBe(
			"see https://user@example.org/",
		);
	});

	test("a long adversarial line is scanned in well under 200 ms (the unbounded key pattern took seconds)", () => {
		for (const long of [
			`${"a-".repeat(20_000)}z`,
			"token".repeat(8_000),
			`${"token-".repeat(6_700)}=`,
			`${"secretpassword".repeat(2_900)}=x`,
		]) {
			const start = performance.now();
			redact(long);
			expect(performance.now() - start, long.slice(0, 12)).toBeLessThan(200);
		}
	});
});

describe("LineRedactor", () => {
	test("lines pass through, a partial line waits for its newline", () => {
		const r = new LineRedactor();
		expect(r.push("hello ")).toBe("");
		expect(r.push("world\nnext")).toBe("hello world\n");
		expect(r.flush()).toBe("next");
	});

	test("a PEM block split across chunks is removed", () => {
		const r = new LineRedactor();
		let out = "";
		const text = `start\n${PEM}\nend\n`;
		for (let i = 0; i < text.length; i += 7)
			out += r.push(text.slice(i, i + 7));
		out += r.flush();
		expect(out).toBe("start\n[redacted]\nend\n");
	});

	test("a secret pair split across chunks is redacted once the line is complete", () => {
		const r = new LineRedactor();
		const out = r.push("password=hun") + r.push("ter2hunter2\n");
		expect(out).toBe("password=[redacted]\n");
	});

	test("a very long line without a newline is released redacted", () => {
		const r = new LineRedactor();
		const out = r.push(
			`password=abcdef${"x".repeat(LineRedactor.MAX_PARTIAL)}`,
		);
		expect(out).toContain("password=[redacted]");
		expect(out).not.toContain("abcdef");
	});
});

describe("ValueRedactor", () => {
	test("a learned value is hidden wherever it appears, other text is kept", () => {
		const r = new ValueRedactor();
		r.learn(["neo-t-secret-value-1"]);
		expect(r.apply("db password is neo-t-secret-value-1!")).toBe(
			"db password is [redacted]!",
		);
		expect(r.apply("nothing here")).toBe("nothing here");
	});

	test("the dollar-doubled and the JSON-escaped forms are hidden too", () => {
		const r = new ValueRedactor();
		const value = 'pa$word "x" y';
		r.learn([value]);
		expect(r.apply(`a ${value} b`)).toBe("a [redacted] b");
		expect(r.apply(`a ${value.replaceAll("$", "$$$$")} b`)).toBe(
			"a [redacted] b",
		);
		expect(r.apply(`{"k":${JSON.stringify(value)}}`)).not.toContain("word");
	});

	test("a multi-line value is hidden line by line", () => {
		const r = new ValueRedactor();
		r.learn(["line-one-secret\nline-two-secret"]);
		expect(r.apply("x line-two-secret y")).toBe("x [redacted] y");
	});

	test("values shorter than four characters are not learned", () => {
		const r = new ValueRedactor();
		r.learn(["a", "ab", "abc", ""]);
		expect(r.apply("abc abc a")).toBe("abc abc a");
	});

	test("the longer of two overlapping values wins", () => {
		const r = new ValueRedactor();
		r.learn(["secret", "secret-long"]);
		expect(r.apply("x secret-long y")).toBe("x [redacted] y");
	});
});
