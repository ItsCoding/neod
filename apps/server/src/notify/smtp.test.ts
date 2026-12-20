import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import {
	type FakeSmtp,
	startFakeSmtp,
} from "../../../../tests/fakes/fake-smtp.js";
import { ehloNameOf, type SmtpConfig, SmtpError, sendMail } from "./smtp.js";

// The SMTP client against an in-process fake server. The certificate is a test-only one for localhost and 127.0.0.1.
const fixture = (name: string) =>
	readFileSync(
		fileURLToPath(new URL(`../iso/__fixtures__/${name}`, import.meta.url)),
		"utf8",
	);
const key = fixture("test-only-key.pem");
const cert = fixture("test-only-cert.pem");

const open: FakeSmtp[] = [];
afterEach(async () => {
	for (const s of open.splice(0)) await s.close();
});
const serve = async (...args: Parameters<typeof startFakeSmtp>) => {
	const s = await startFakeSmtp(...args);
	open.push(s);
	return s;
};

const config = (port: number, extra: Partial<SmtpConfig> = {}): SmtpConfig => ({
	host: "127.0.0.1",
	port,
	security: "none",
	user: "",
	from: "neo@example.org",
	to: ["owner@example.org"],
	...extra,
});
const message = { subject: "Backup failed", text: "Line one\n.\nLine three" };
const fast = { replyTimeoutMs: 400, totalTimeoutMs: 3000 };

async function rejection(p: Promise<unknown>): Promise<SmtpError> {
	try {
		await p;
	} catch (e) {
		expect(e).toBeInstanceOf(SmtpError);
		return e as SmtpError;
	}
	throw new Error("did not reject");
}

describe("sendMail", () => {
	test("none: sends one message, dot-stuffed on the wire and intact after the server's unstuffing", async () => {
		const smtp = await serve({ mode: "plain" });
		const r = await sendMail(config(smtp.port), message, fast);
		expect(r).toEqual({ refused: 0 });
		expect(smtp.mails).toHaveLength(1);
		const mail = smtp.mails[0];
		expect(mail?.from).toBe("neo@example.org");
		expect(mail?.to).toEqual(["owner@example.org"]);
		expect(mail?.secure).toBe(false);
		expect(mail?.data).toContain("Subject: Backup failed");
		expect(mail?.data.endsWith("Line one\r\n.\r\nLine three")).toBe(true);
		expect(smtp.commands.slice(0, 2)).toEqual([
			"EHLO localhost",
			"MAIL FROM:<neo@example.org>",
		]);
	});

	test("implicit TLS with a certificate that is checked", async () => {
		const smtp = await serve({ mode: "tls", key, cert });
		await sendMail(config(smtp.port, { security: "tls" }), message, {
			...fast,
			tls: { ca: cert },
		});
		expect(smtp.mails[0]?.secure).toBe(true);
	});

	test("implicit TLS refuses a certificate no root vouches for", async () => {
		const smtp = await serve({ mode: "tls", key, cert });
		const e = await rejection(
			sendMail(config(smtp.port, { security: "tls" }), message, fast),
		);
		expect(e.failure).toBe("tls");
		expect(smtp.mails).toHaveLength(0);
	});

	test("implicit TLS refuses a certificate that vouches for another host name", async () => {
		// trusted by us, but made for neo.lab.example.com, not for the 127.0.0.1 we connect to
		const other = fileURLToPath(
			new URL("../helper/__fixtures__/tls/", import.meta.url),
		);
		const otherCert = readFileSync(`${other}panel.cert.pem`, "utf8");
		const otherKey = readFileSync(`${other}panel.test-key.pem`, "utf8");
		const smtp = await serve({ mode: "tls", key: otherKey, cert: otherCert });
		const e = await rejection(
			sendMail(config(smtp.port, { security: "tls" }), message, {
				...fast,
				tls: { ca: otherCert },
			}),
		);
		expect(e.failure).toBe("tls");
		expect(smtp.mails).toHaveLength(0);
	});

	test("STARTTLS: upgrades, says EHLO again, then sends over the encrypted connection", async () => {
		const smtp = await serve({ mode: "plain", key, cert });
		await sendMail(config(smtp.port, { security: "starttls" }), message, {
			...fast,
			tls: { ca: cert },
		});
		expect(smtp.mails[0]?.secure).toBe(true);
		expect(smtp.commands.filter((c) => c.startsWith("EHLO"))).toHaveLength(2);
		expect(smtp.commands.indexOf("STARTTLS")).toBeLessThan(
			smtp.commands.indexOf("MAIL FROM:<neo@example.org>"),
		);
	});

	test("STARTTLS is never skipped: a server that does not offer it gets nothing", async () => {
		const smtp = await serve({ mode: "plain", starttls: false, auth: "PLAIN" });
		const e = await rejection(
			sendMail(
				config(smtp.port, {
					security: "starttls",
					user: "neo",
					password: "s3cret-pass",
				}),
				message,
				fast,
			),
		);
		expect(e.failure).toBe("starttls");
		expect(smtp.commands).not.toContain("DATA");
		expect(smtp.authPayloads).toEqual([]);
	});

	test("STARTTLS with an untrusted certificate stops before the login", async () => {
		const smtp = await serve({
			mode: "plain",
			key,
			cert,
			auth: "PLAIN",
			user: "neo",
			password: "pw",
		});
		const e = await rejection(
			sendMail(
				config(smtp.port, {
					security: "starttls",
					user: "neo",
					password: "pw",
				}),
				message,
				fast,
			),
		);
		expect(e.failure).toBe("tls");
		expect(smtp.authPayloads).toEqual([]);
		expect(smtp.mails).toHaveLength(0);
	});

	test("STARTTLS: bytes sent together with the 220 end the attempt", async () => {
		const smtp = await serve({
			mode: "plain",
			key,
			cert,
			injectAfterStarttls: "250 injected\r\n",
		});
		const e = await rejection(
			sendMail(config(smtp.port, { security: "starttls" }), message, {
				...fast,
				tls: { ca: cert },
			}),
		);
		expect(e.failure).toBe("starttls");
		expect(smtp.mails).toHaveLength(0);
	});

	test("STARTTLS answered with anything but 220 ends the attempt", async () => {
		const smtp = await serve({
			mode: "plain",
			key,
			cert,
			script: { STARTTLS: ["454 TLS not available"] },
		});
		const e = await rejection(
			sendMail(config(smtp.port, { security: "starttls" }), message, fast),
		);
		expect(e.failure).toBe("starttls");
		expect(e.code).toBe(454);
	});

	test("AUTH PLAIN: the credentials are sent, and never appear in an error", async () => {
		const smtp = await serve({
			mode: "plain",
			auth: "LOGIN PLAIN",
			user: "neo",
			password: "pa ss;word",
		});
		await sendMail(
			config(smtp.port, { user: "neo", password: "pa ss;word" }),
			message,
			fast,
		);
		expect(Buffer.from(smtp.authPayloads[0] ?? "", "base64").toString()).toBe(
			"\0neo\0pa ss;word",
		);
		expect(smtp.mails).toHaveLength(1);
	});

	test("AUTH LOGIN when PLAIN is not offered", async () => {
		const smtp = await serve({
			mode: "plain",
			auth: "LOGIN",
			user: "neo",
			password: "pw1",
		});
		await sendMail(
			config(smtp.port, { user: "neo", password: "pw1" }),
			message,
			fast,
		);
		expect(smtp.authPayloads).toHaveLength(2);
		expect(Buffer.from(smtp.authPayloads[0] ?? "", "base64").toString()).toBe(
			"neo",
		);
		expect(smtp.mails).toHaveLength(1);
	});

	test("a wrong password is a login failure whose text has no password in it", async () => {
		const smtp = await serve({
			mode: "plain",
			auth: "PLAIN",
			user: "neo",
			password: "right",
		});
		const e = await rejection(
			sendMail(
				config(smtp.port, { user: "neo", password: "wrong-pass-123" }),
				message,
				fast,
			),
		);
		expect(e.failure).toBe("auth");
		expect(e.code).toBe(535);
		expect(JSON.stringify([e.message, e.failure])).not.toContain(
			"wrong-pass-123",
		);
		expect(smtp.commands.join("\n")).not.toContain("wrong-pass-123");
	});

	test("a login the server cannot do with PLAIN or LOGIN is refused", async () => {
		const smtp = await serve({ mode: "plain", auth: "CRAM-MD5" });
		const e = await rejection(
			sendMail(
				config(smtp.port, { user: "neo", password: "x" }),
				message,
				fast,
			),
		);
		expect(e.failure).toBe("auth");
	});

	test("a multi-line error reply is read to its end and reported by code only", async () => {
		const smtp = await serve({
			mode: "plain",
			script: {
				MAIL: [
					"550-5.7.1 first line",
					"550-5.7.1 second line",
					"550 5.7.1 last line",
				],
			},
		});
		const e = await rejection(sendMail(config(smtp.port), message, fast));
		expect(e.failure).toBe("sender");
		expect(e.code).toBe(550);
		expect(e.message).not.toContain("first line");
	});

	test("one refused recipient does not stop the others; all refused does", async () => {
		const smtp = await serve({ mode: "plain", refuse: ["bad@example.org"] });
		const r = await sendMail(
			config(smtp.port, { to: ["bad@example.org", "good@example.org"] }),
			message,
			fast,
		);
		expect(r.refused).toBe(1);
		expect(smtp.mails[0]?.to).toEqual(["good@example.org"]);
		const e = await rejection(
			sendMail(config(smtp.port, { to: ["bad@example.org"] }), message, fast),
		);
		expect(e.failure).toBe("recipient");
	});

	test("a server that never answers ends with a timeout", async () => {
		const smtp = await serve({ mode: "plain", silent: ["DATA"] });
		const started = Date.now();
		const e = await rejection(sendMail(config(smtp.port), message, fast));
		expect(e.failure).toBe("timeout");
		expect(Date.now() - started).toBeLessThan(2000);
	});

	test("a server that never greets ends with a timeout", async () => {
		const smtp = await serve({ mode: "plain", script: { GREETING: [] } });
		const e = await rejection(sendMail(config(smtp.port), message, fast));
		expect(e.failure).toBe("timeout");
	});

	test("a server that cannot be reached is a connect failure", async () => {
		const smtp = await serve({ mode: "plain" });
		const port = smtp.port;
		await smtp.close();
		open.pop();
		const e = await rejection(sendMail(config(port), message, fast));
		expect(e.failure).toBe("connect");
	});

	test("CR or LF in an address or the subject is refused before anything is sent", async () => {
		const smtp = await serve({ mode: "plain" });
		const bad = [
			sendMail(
				config(smtp.port, { from: "a@example.org\r\nRCPT TO:<x@y.z>" }),
				message,
				fast,
			),
			sendMail(
				config(smtp.port, { to: ["a@example.org\r\nBcc: x@y.z"] }),
				message,
				fast,
			),
			sendMail(
				config(smtp.port),
				{ subject: "x\r\nBcc: y@z.a", text: "t" },
				fast,
			),
			sendMail(
				config(smtp.port, { user: "a\r\nb", password: "x" }),
				message,
				fast,
			),
		];
		for (const p of bad) expect((await rejection(p)).failure).toBe("invalid");
		expect(smtp.commands).toEqual([]);
	});

	test("an endless reply line is cut off", async () => {
		const smtp = await serve({
			mode: "plain",
			script: { GREETING: [`220 ${"x".repeat(10_000)}`] },
		});
		const e = await rejection(sendMail(config(smtp.port), message, fast));
		expect(e.failure).toBe("protocol");
	});
});

describe("ehloNameOf", () => {
	test("keeps a host name, fixes what a server would refuse and falls back to localhost", () => {
		expect(ehloNameOf("neo-box")).toBe("neo-box");
		expect(ehloNameOf("Neo-Box.Home.Example.org")).toBe(
			"neo-box.home.example.org",
		);
		expect(ehloNameOf("my box_1\r\nQUIT")).toBe("mybox1quit");
		expect(ehloNameOf("")).toBe("localhost");
		expect(ehloNameOf("..--")).toBe("localhost");
		expect(ehloNameOf("a".repeat(300)).length).toBeLessThanOrEqual(253);
	});
});
