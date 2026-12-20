import { isIP, connect as netConnect, type Socket } from "node:net";
import { type ConnectionOptions, connect as tlsConnect } from "node:tls";
import type { SmtpSecurity } from "@neo/shared";
import {
	assertSafeAddress,
	buildMessage,
	dotStuff,
	MailError,
} from "./mail.js";

// A small SMTP submission client on `node:net` and `node:tls` (spec 8 item 20: no mail package). One connection, one message:
// implicit TLS (`tls`), STARTTLS or, only when the owner chose it, no encryption. The certificate is always checked for the host
// the owner typed. STARTTLS is never skipped: a server that does not offer it, or answers anything but 220, ends the attempt (no
// silent downgrade), and bytes that arrive together with the 220 are refused (a plain-text injection into the TLS session).
// Every wait has a timeout, replies and messages have size limits, and errors are fixed sentences: the other side's text and the
// password never go into an error.

export type SmtpFailure =
	| "connect"
	| "tls"
	| "starttls"
	| "auth"
	| "sender"
	| "recipient"
	| "data"
	| "protocol"
	| "timeout"
	| "size"
	| "invalid";

export class SmtpError extends Error {
	constructor(
		readonly failure: SmtpFailure,
		message: string,
		/** The three-digit reply code that ended the attempt, when there was one. */
		readonly code?: number,
	) {
		super(message);
		this.name = "SmtpError";
	}
}

export interface SmtpConfig {
	host: string;
	port: number;
	security: SmtpSecurity;
	/** Empty: no login. */
	user: string;
	password?: string | undefined;
	from: string;
	to: string[];
}

export interface SmtpOptions {
	/** How long one answer may take (ms). Default 15 s. */
	replyTimeoutMs?: number;
	/** How long the whole attempt may take (ms). Default 60 s. */
	totalTimeoutMs?: number;
	/** What is said after EHLO. Default `localhost`. */
	ehloName?: string;
	/** Extra TLS options (tests give their own CA; production leaves it out, so the system's roots and the host name are checked). */
	tls?: Pick<ConnectionOptions, "ca">;
	now?: () => number;
}

export interface SmtpResult {
	/** Recipients the server refused while others were accepted. */
	refused: number;
}

const MAX_LINE = 4096;
const MAX_REPLY_LINES = 100;

interface Reply {
	code: number;
	lines: string[];
}

/** Reads lines off a socket, one reply (possibly several lines) at a time. */
class Wire {
	private buffer = "";
	private waiter: (() => void) | undefined;
	private failure: SmtpError | undefined;
	socket: Socket;

	constructor(socket: Socket) {
		this.socket = socket;
		this.attach(socket);
	}

	private attach(socket: Socket): void {
		// no `setEncoding`: the plain socket is handed to TLS later, which needs the raw bytes
		socket.on("data", (chunk: Buffer) => {
			this.buffer += chunk.toString("latin1");
			// a server that never ends a line must not make us hold the memory
			if (this.buffer.length > MAX_LINE * MAX_REPLY_LINES)
				this.fail(new SmtpError("protocol", "The server sent too much."));
			this.wake();
		});
		socket.on("error", () =>
			this.fail(new SmtpError("connect", "The connection broke.")),
		);
		socket.on("close", () =>
			this.fail(new SmtpError("connect", "The server closed the connection.")),
		);
	}

	/** Switches to the encrypted socket made from the plain one. */
	replace(next: Socket): void {
		this.socket = next;
		this.buffer = "";
		this.failure = undefined;
		this.attach(next);
	}

	/** Anything received that was not read yet. */
	get pending(): number {
		return this.buffer.length;
	}

	fail(error: SmtpError): void {
		this.failure ??= error;
		this.wake();
	}

	private wake(): void {
		const w = this.waiter;
		this.waiter = undefined;
		w?.();
	}

	/** One line (without its CRLF), waiting up to `timeoutMs`. */
	private async line(timeoutMs: number): Promise<string> {
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			const at = this.buffer.indexOf("\n");
			if (at >= 0) {
				const line = this.buffer.slice(0, at).replace(/\r$/, "");
				this.buffer = this.buffer.slice(at + 1);
				if (line.length > MAX_LINE)
					throw new SmtpError("protocol", "The server sent a line too long.");
				return line;
			}
			if (this.buffer.length > MAX_LINE)
				throw new SmtpError("protocol", "The server sent a line too long.");
			if (this.failure) throw this.failure;
			const left = deadline - Date.now();
			if (left <= 0)
				throw new SmtpError("timeout", "The server did not answer in time.");
			await new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, left);
				this.waiter = () => {
					clearTimeout(timer);
					resolve();
				};
			});
		}
	}

	async reply(timeoutMs: number): Promise<Reply> {
		const lines: string[] = [];
		let code = 0;
		for (;;) {
			const line = await this.line(timeoutMs);
			const m = /^(\d{3})([ -])(.*)$/.exec(line);
			if (!m)
				throw new SmtpError(
					"protocol",
					"The server sent something unexpected.",
				);
			const n = Number(m[1]);
			if (lines.length > 0 && n !== code)
				throw new SmtpError(
					"protocol",
					"The server sent something unexpected.",
				);
			code = n;
			lines.push(m[3] ?? "");
			if (lines.length > MAX_REPLY_LINES)
				throw new SmtpError("protocol", "The server sent too much.");
			if (m[2] === " ") return { code, lines };
		}
	}

	write(data: string): void {
		this.socket.write(data);
	}
}

const sanitizeCommandArg = (value: string): string => {
	assertSafeAddress(value);
	return value;
};

/** This host's name as a safe EHLO argument: letters, digits, dots and dashes only; `localhost` when nothing is left. */
export function ehloNameOf(host: string): string {
	const name = host
		.toLowerCase()
		.replace(/[^a-z0-9.-]/g, "")
		.replace(/^[.-]+|[.-]+$/g, "")
		.slice(0, 253)
		.replace(/[.-]+$/, "");
	return name === "" ? "localhost" : name;
}

/** Sends one message. Resolves when the server accepted it; rejects with an `SmtpError` (fixed sentences only). */
export async function sendMail(
	config: SmtpConfig,
	message: { subject: string; text: string },
	options: SmtpOptions = {},
): Promise<SmtpResult> {
	const replyMs = options.replyTimeoutMs ?? 15_000;
	const totalMs = options.totalTimeoutMs ?? 60_000;
	const ehlo = options.ehloName ?? "localhost";
	let wire: Wire | undefined;
	let total: ReturnType<typeof setTimeout> | undefined;
	try {
		let data: string;
		try {
			sanitizeCommandArg(config.from);
			for (const a of config.to) sanitizeCommandArg(a);
			data = dotStuff(
				buildMessage({
					from: config.from,
					to: config.to,
					subject: message.subject,
					text: message.text,
					...(options.now ? { now: options.now() } : {}),
				}),
			);
		} catch (error) {
			if (error instanceof MailError || error instanceof SmtpError)
				throw new SmtpError("invalid", error.message);
			throw error;
		}
		if (/[\r\n\0]/.test(config.user) || /[\r\n\0]/.test(config.password ?? ""))
			throw new SmtpError("invalid", "The login has a line break.");
		const hostIsIp = isIP(config.host) !== 0;
		const tlsBase: ConnectionOptions = {
			host: config.host,
			...(hostIsIp ? {} : { servername: config.host }),
			rejectUnauthorized: true,
			minVersion: "TLSv1.2",
			...(options.tls?.ca ? { ca: options.tls.ca } : {}),
		};

		const socket = await openSocket(config, tlsBase, replyMs);
		wire = new Wire(socket);
		total = setTimeout(() => {
			wire?.fail(new SmtpError("timeout", "Sending took too long."));
			wire?.socket.destroy();
		}, totalMs);
		const w = wire;

		const expect = async (
			ok: (code: number) => boolean,
			failure: SmtpFailure,
			sentence: string,
		): Promise<Reply> => {
			const r = await w.reply(replyMs);
			if (!ok(r.code))
				throw new SmtpError(failure, `${sentence} (${r.code})`, r.code);
			return r;
		};
		const command = async (
			line: string,
			ok: (code: number) => boolean,
			failure: SmtpFailure,
			sentence: string,
		): Promise<Reply> => {
			w.write(`${line}\r\n`);
			return expect(ok, failure, sentence);
		};
		const is2xx = (c: number) => c >= 200 && c < 300;

		await expect((c) => c === 220, "protocol", "The server did not greet us");
		let caps = await ehloCaps(command, ehlo);

		if (config.security === "starttls") {
			if (!caps.has("STARTTLS"))
				throw new SmtpError(
					"starttls",
					"The server does not offer STARTTLS, so nothing was sent.",
				);
			await command(
				"STARTTLS",
				(c) => c === 220,
				"starttls",
				"The server refused STARTTLS",
			);
			// Bytes that came with the 220 were sent before the handshake: they do not belong to the encrypted session.
			if (w.pending > 0)
				throw new SmtpError(
					"starttls",
					"The server sent data before the encryption started.",
				);
			const secure = await upgrade(w.socket, tlsBase, replyMs);
			w.replace(secure);
			caps = await ehloCaps(command, ehlo);
		}

		if (config.user !== "") {
			await authenticate(
				w,
				command,
				caps,
				config.user,
				config.password ?? "",
				replyMs,
			);
		}

		await command(
			`MAIL FROM:<${config.from}>`,
			is2xx,
			"sender",
			"The server refused the sender address",
		);
		let accepted = 0;
		let lastRefusal: SmtpError | undefined;
		for (const to of config.to) {
			w.write(`RCPT TO:<${to}>\r\n`);
			const r = await w.reply(replyMs);
			if (r.code === 250 || r.code === 251) accepted += 1;
			else
				lastRefusal = new SmtpError(
					"recipient",
					`The server refused a recipient (${r.code})`,
					r.code,
				);
		}
		if (accepted === 0 && lastRefusal) throw lastRefusal;
		await command(
			"DATA",
			(c) => c === 354,
			"data",
			"The server did not take the message",
		);
		w.write(data);
		await expect(
			(c) => c === 250,
			"data",
			"The server did not accept the message",
		);
		w.write("QUIT\r\n");
		// let the server end it, so it does not log a lost connection; the answer does not matter
		await w.reply(2_000).catch(() => undefined);
		return { refused: config.to.length - accepted };
	} catch (error) {
		if (error instanceof SmtpError) throw error;
		throw new SmtpError("protocol", "The mail could not be sent.");
	} finally {
		if (total) clearTimeout(total);
		wire?.socket.destroy();
	}
}

function openSocket(
	config: SmtpConfig,
	tlsBase: ConnectionOptions,
	timeoutMs: number,
): Promise<Socket> {
	return new Promise<Socket>((resolve, reject) => {
		const failWith = (error: SmtpError) => reject(error);
		const timer = setTimeout(() => {
			socket.destroy();
			failWith(
				new SmtpError("timeout", "The server could not be reached in time."),
			);
		}, timeoutMs);
		const done = (s: Socket) => {
			clearTimeout(timer);
			s.removeAllListeners("error");
			resolve(s);
		};
		const socket: Socket =
			config.security === "tls"
				? tlsConnect({ ...tlsBase, port: config.port }, () => done(socket))
				: netConnect({ host: config.host, port: config.port }, () =>
						done(socket),
					);
		socket.once("error", (error: NodeJS.ErrnoException) => {
			clearTimeout(timer);
			failWith(
				config.security === "tls" && isCertificateError(error)
					? new SmtpError("tls", "The server's certificate was not accepted.")
					: new SmtpError("connect", "The server could not be reached."),
			);
		});
	});
}

function upgrade(
	plain: Socket,
	tlsBase: ConnectionOptions,
	timeoutMs: number,
): Promise<Socket> {
	return new Promise<Socket>((resolve, reject) => {
		plain.removeAllListeners("data");
		plain.removeAllListeners("error");
		plain.removeAllListeners("close");
		const timer = setTimeout(() => {
			secure.destroy();
			reject(new SmtpError("timeout", "The encryption did not start in time."));
		}, timeoutMs);
		const secure = tlsConnect({ ...tlsBase, socket: plain }, () => {
			clearTimeout(timer);
			secure.removeAllListeners("error");
			resolve(secure);
		});
		secure.once("error", (error: NodeJS.ErrnoException) => {
			clearTimeout(timer);
			reject(
				isCertificateError(error)
					? new SmtpError("tls", "The server's certificate was not accepted.")
					: new SmtpError("tls", "The encryption could not be started."),
			);
		});
	});
}

function isCertificateError(error: NodeJS.ErrnoException): boolean {
	const code = error.code ?? "";
	return (
		code.startsWith("ERR_TLS_CERT") ||
		code.includes("CERT") ||
		code === "DEPTH_ZERO_SELF_SIGNED_CERT" ||
		code === "SELF_SIGNED_CERT_IN_CHAIN" ||
		code === "UNABLE_TO_VERIFY_LEAF_SIGNATURE" ||
		code === "ERR_TLS_HOSTNAME_MISMATCH"
	);
}

type Command = (
	line: string,
	ok: (code: number) => boolean,
	failure: SmtpFailure,
	sentence: string,
) => Promise<Reply>;

/** EHLO and the capabilities it lists (upper case keyword, then its parameters). */
async function ehloCaps(
	command: Command,
	name: string,
): Promise<Map<string, string>> {
	const r = await command(
		`EHLO ${name}`,
		(c) => c === 250,
		"protocol",
		"The server did not accept our greeting",
	);
	const caps = new Map<string, string>();
	for (const line of r.lines.slice(1)) {
		const [keyword, ...rest] = line.trim().split(/\s+/);
		if (keyword) caps.set(keyword.toUpperCase(), rest.join(" ").toUpperCase());
	}
	return caps;
}

async function authenticate(
	w: Wire,
	command: Command,
	caps: Map<string, string>,
	user: string,
	password: string,
	replyMs: number,
): Promise<void> {
	const methods = (caps.get("AUTH") ?? "").split(/\s+/);
	const fail = (r: { code?: number }) =>
		new SmtpError(
			"auth",
			`The server did not accept the login${r.code ? ` (${r.code})` : ""}`,
			r.code,
		);
	if (methods.includes("PLAIN")) {
		const token = Buffer.from(`\0${user}\0${password}`, "utf8").toString(
			"base64",
		);
		w.write(`AUTH PLAIN ${token}\r\n`);
		const r = await w.reply(replyMs);
		if (r.code !== 235) throw fail(r);
		return;
	}
	if (methods.includes("LOGIN")) {
		await command(
			"AUTH LOGIN",
			(c) => c === 334,
			"auth",
			"The server did not accept the login",
		);
		w.write(`${Buffer.from(user, "utf8").toString("base64")}\r\n`);
		const second = await w.reply(replyMs);
		if (second.code !== 334) throw fail(second);
		w.write(`${Buffer.from(password, "utf8").toString("base64")}\r\n`);
		const third = await w.reply(replyMs);
		if (third.code !== 235) throw fail(third);
		return;
	}
	throw new SmtpError(
		"auth",
		"The server offers no login method neod can use (PLAIN or LOGIN).",
	);
}
