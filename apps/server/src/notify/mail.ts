import { randomUUID } from "node:crypto";

// The one message neo sends: UTF-8 text, the subject as RFC 2047 encoded words, the body quoted-printable with CRLF line ends. The
// builder refuses anything that could add a header or end the message early (CR or LF in a subject or an address); the SMTP client
// dot-stuffs the finished text on the wire.

export class MailError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "MailError";
	}
}

/** Biggest text body neo sends (the notifications are a few lines; this stops a runaway caller). */
export const MAX_BODY_BYTES = 100_000;
const MAX_SUBJECT_CHARS = 300;

const CTL = /[\r\n\0]/;

/** An address that can go into a header or a command: no CR, LF, NUL, space, angle bracket or quote. */
export function assertSafeAddress(address: string): void {
	if (address.length === 0 || address.length > 254)
		throw new MailError("not a valid address");
	if (/[\r\n\0\s<>"]/.test(address) || !address.includes("@"))
		throw new MailError("not a valid address");
}

/** `text` as RFC 2047 `B` encoded words of at most 75 characters each, joined by folding white space; plain ASCII stays as is. */
export function encodeSubject(subject: string): string {
	if (CTL.test(subject)) throw new MailError("a subject has no line breaks");
	const clean = subject.trim();
	if (clean.length === 0) throw new MailError("a message needs a subject");
	if (clean.length > MAX_SUBJECT_CHARS)
		throw new MailError("the subject is too long");
	if (/^[\x20-\x7e]+$/.test(clean) && clean.length <= 70) return clean;
	// Words of at most 45 bytes: base64 of 45 bytes is 60 characters, plus `=?UTF-8?B?` and `?=` stays under 75.
	const words: string[] = [];
	let chunk: string[] = [];
	let bytes = 0;
	for (const ch of clean) {
		const size = Buffer.byteLength(ch, "utf8");
		if (bytes + size > 45) {
			words.push(chunk.join(""));
			chunk = [];
			bytes = 0;
		}
		chunk.push(ch);
		bytes += size;
	}
	if (chunk.length > 0) words.push(chunk.join(""));
	return words
		.map((w) => `=?UTF-8?B?${Buffer.from(w, "utf8").toString("base64")}?=`)
		.join("\r\n ");
}

/** Quoted-printable (RFC 2045) of UTF-8 text: hard line breaks become CRLF, no line is longer than 76 characters. */
export function encodeQuotedPrintable(text: string): string {
	const lines = text.replace(/\r\n?/g, "\n").split("\n");
	const out: string[] = [];
	for (const line of lines) {
		const bytes = Buffer.from(line, "utf8");
		let current = "";
		for (let i = 0; i < bytes.length; i++) {
			const b = bytes[i] as number;
			const last = i === bytes.length - 1;
			let piece: string;
			const trailingSpace = (b === 0x20 || b === 0x09) && last;
			if (
				(b >= 0x21 && b <= 0x7e && b !== 0x3d) ||
				((b === 0x20 || b === 0x09) && !trailingSpace)
			)
				piece = String.fromCharCode(b);
			else piece = `=${b.toString(16).toUpperCase().padStart(2, "0")}`;
			// leave room for the soft break `=`
			if (current.length + piece.length > 75) {
				out.push(`${current}=`);
				current = "";
			}
			current += piece;
		}
		out.push(current);
	}
	return out.join("\r\n");
}

export interface MailInput {
	from: string;
	to: string[];
	subject: string;
	text: string;
	now?: number;
	/** The part after `@` in the Message-ID; the sender's own domain by default. */
	idDomain?: string;
}

/** The whole message (headers, blank line, body) with CRLF line ends and no final dot; the client stuffs and ends it. */
export function buildMessage(input: MailInput): string {
	assertSafeAddress(input.from);
	if (input.to.length === 0) throw new MailError("a message needs a recipient");
	for (const a of input.to) assertSafeAddress(a);
	if (Buffer.byteLength(input.text, "utf8") > MAX_BODY_BYTES)
		throw new MailError("the message is too long");
	const domain = input.idDomain ?? input.from.split("@")[1] ?? "localhost";
	const headers = [
		`From: ${input.from}`,
		`To: ${input.to.join(", ")}`,
		`Subject: ${encodeSubject(input.subject)}`,
		`Date: ${new Date(input.now ?? Date.now()).toUTCString()}`,
		`Message-ID: <${randomUUID()}@${domain}>`,
		"MIME-Version: 1.0",
		"Content-Type: text/plain; charset=UTF-8",
		"Content-Transfer-Encoding: quoted-printable",
		"Auto-Submitted: auto-generated",
	];
	return `${headers.join("\r\n")}\r\n\r\n${encodeQuotedPrintable(input.text)}\r\n`;
}

/** Dot-stuffs a message for the DATA command: a line that starts with `.` gets a second one. Ends with `\r\n.\r\n`. */
export function dotStuff(message: string): string {
	const body = message.endsWith("\r\n") ? message : `${message}\r\n`;
	return `${body.replace(/(^|\r\n)\./g, "$1..")}.\r\n`;
}
