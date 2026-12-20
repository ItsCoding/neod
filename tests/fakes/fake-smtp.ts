import { createServer as netServer, type Server, type Socket } from "node:net";
import { TLSSocket, createServer as tlsServer } from "node:tls";

// A fake SMTP server in the test's own process (tests only): it records what the client says and sends scripted replies. No
// outbound traffic, no real mail.

export interface FakeSmtpOptions {
	/** `tls`: implicit TLS; `plain`: starts in the clear (and offers STARTTLS when `key` is given and `starttls` is not false). */
	mode: "plain" | "tls";
	key?: string;
	cert?: string;
	/** Offer STARTTLS in EHLO (default true when a key is given). */
	starttls?: boolean;
	/** The AUTH line of EHLO, e.g. `PLAIN LOGIN`; none: no AUTH offered. */
	auth?: string;
	/** Credentials that make AUTH succeed. */
	user?: string;
	password?: string;
	/** Replies to override, keyed by the command verb (`RCPT`, `MAIL`, `DATA`, `EHLO`, `AUTH`, `.`), as raw lines without CRLF. */
	script?: Record<string, string[]>;
	/** Recipients answered with a multi-line 550. */
	refuse?: string[];
	/** Commands that get no answer at all (the client's timeout must fire). */
	silent?: string[];
	/** Extra bytes sent right behind the `220` of STARTTLS (an injection attempt). */
	injectAfterStarttls?: string;
}

export interface CapturedMail {
	from: string;
	to: string[];
	/** The message exactly as received, dot-unstuffed, without the final `.` line. */
	data: string;
	secure: boolean;
}

export interface FakeSmtp {
	port: number;
	mails: CapturedMail[];
	/** Every command line received, in order (the AUTH payloads are replaced by `AUTH <method> <redacted>` for the test's own log). */
	commands: string[];
	/** The raw AUTH payload lines, for the tests that check what was sent. */
	authPayloads: string[];
	close(): Promise<void>;
}

export async function startFakeSmtp(
	options: FakeSmtpOptions,
): Promise<FakeSmtp> {
	const mails: CapturedMail[] = [];
	const commands: string[] = [];
	const authPayloads: string[] = [];
	const sockets = new Set<Socket>();
	const handler = (initial: Socket) => {
		sockets.add(initial);
		initial.on("close", () => sockets.delete(initial));
		initial.on("error", () => {});
		let sock: Socket = initial;
		let secure = initial instanceof TLSSocket;
		let buffer = "";
		let from = "";
		let to: string[] = [];
		let inData = false;
		let data = "";
		let authStep: "none" | "login-user" | "login-pass" = "none";
		const send = (lines: string[]) => {
			for (const l of lines) sock.write(`${l}\r\n`);
		};
		const reply = (verb: string, fallback: string[]) => {
			if (options.silent?.includes(verb)) return;
			send(options.script?.[verb] ?? fallback);
		};
		const ehlo = (): string[] => {
			const lines = ["250-fake.example.org", "250-8BITMIME"];
			if (
				!secure &&
				options.key &&
				options.starttls !== false &&
				options.mode === "plain"
			)
				lines.push("250-STARTTLS");
			if (options.auth) lines.push(`250-AUTH ${options.auth}`);
			lines.push("250 SIZE 1000000");
			return lines;
		};
		const line = (text: string) => {
			if (inData) {
				if (text === ".") {
					inData = false;
					mails.push({
						from,
						to,
						data: data.replace(/\r\n$/, ""),
						secure,
					});
					data = "";
					return reply(".", ["250 2.0.0 queued"]);
				}
				data += `${text.startsWith("..") ? text.slice(1) : text}\r\n`;
				return;
			}
			if (authStep === "login-user") {
				authPayloads.push(text);
				authStep = "login-pass";
				return send(["334 UGFzc3dvcmQ6"]);
			}
			if (authStep === "login-pass") {
				authPayloads.push(text);
				authStep = "none";
				const ok =
					Buffer.from(authPayloads.at(-1) ?? "", "base64").toString() ===
					options.password;
				return reply("AUTH", [ok ? "235 2.7.0 ok" : "535 5.7.8 bad"]);
			}
			const verb = text.split(" ")[0]?.toUpperCase() ?? "";
			commands.push(
				verb === "AUTH" ? `AUTH ${text.split(" ")[1] ?? ""} <redacted>` : text,
			);
			switch (verb) {
				case "EHLO":
					return reply("EHLO", ehlo());
				case "STARTTLS": {
					if (options.silent?.includes("STARTTLS")) return;
					const tlsReply = options.script?.STARTTLS;
					if (tlsReply) return send(tlsReply);
					sock.write(`220 ready\r\n${options.injectAfterStarttls ?? ""}`);
					const plain = sock;
					plain.removeAllListeners("data");
					const upgraded = new TLSSocket(plain, {
						isServer: true,
						key: options.key,
						cert: options.cert,
					});
					upgraded.on("error", () => {});
					upgraded.on("data", (chunk: Buffer) => feed(chunk));
					sock = upgraded;
					sockets.add(upgraded);
					secure = true;
					buffer = "";
					return;
				}
				case "AUTH": {
					const [, method, payload] = text.split(" ");
					if (method?.toUpperCase() === "PLAIN" && payload) {
						authPayloads.push(payload);
						const [, user, pass] = Buffer.from(payload, "base64")
							.toString()
							.split("\0");
						const ok = user === options.user && pass === options.password;
						return reply("AUTH", [ok ? "235 2.7.0 ok" : "535 5.7.8 bad"]);
					}
					if (method?.toUpperCase() === "LOGIN") {
						authStep = "login-user";
						return send(["334 VXNlcm5hbWU6"]);
					}
					return send(["504 unsupported"]);
				}
				case "MAIL":
					from = /<([^>]*)>/.exec(text)?.[1] ?? "";
					to = [];
					return reply("MAIL", ["250 ok"]);
				case "RCPT": {
					const rcpt = /<([^>]*)>/.exec(text)?.[1] ?? "";
					if (options.refuse?.includes(rcpt))
						return send(["550-5.1.1 no such user", "550 5.1.1 try elsewhere"]);
					to.push(rcpt);
					return reply("RCPT", ["250 ok"]);
				}
				case "DATA":
					if (options.silent?.includes("DATA")) return;
					if (options.script?.DATA) return send(options.script.DATA);
					inData = true;
					return send(["354 go ahead"]);
				case "QUIT":
					send(["221 bye"]);
					return sock.end();
				default:
					return send(["500 unknown"]);
			}
		};
		const feed = (chunk: Buffer) => {
			buffer += chunk.toString("latin1");
			for (;;) {
				const at = buffer.indexOf("\r\n");
				if (at < 0) return;
				const text = buffer.slice(0, at);
				buffer = buffer.slice(at + 2);
				line(text);
			}
		};
		initial.on("data", (chunk: Buffer) => feed(chunk));
		send(options.script?.GREETING ?? ["220 fake.example.org ESMTP"]);
	};
	const server: Server =
		options.mode === "tls"
			? tlsServer({ key: options.key, cert: options.cert }, handler)
			: netServer(handler);
	await new Promise<void>((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve()),
	);
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("no port");
	return {
		port: address.port,
		mails,
		commands,
		authPayloads,
		close: () =>
			new Promise<void>((resolve) => {
				for (const s of sockets) s.destroy();
				server.close(() => resolve());
			}),
	};
}
