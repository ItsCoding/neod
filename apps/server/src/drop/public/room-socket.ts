import type { IncomingMessage } from "node:http";
import type { WebSocket } from "ws";
import { WS_MESSAGE_MAX_BYTES } from "../internal-protocol.js";
import type { DropApi } from "./api-client.js";

// The link between a guest's browser and a room: one WebSocket on this service, relayed to neo's room routes (the event stream
// and the small POSTs). This file imports no database and no file system, like the rest of drop/public.

/** What a page may send per second, at most (a burst of ICE candidates is batched by the page). */
export const WS_MESSAGES_PER_SECOND = 10;
/** A socket that sends nothing for this long (the page pings every 20 s) is half open and is closed. */
export const WS_IDLE_MS = 120_000;
/** The most a page's side may have waiting unsent to it before it is cut off (a client that does not read). */
const WS_BACKLOG_BYTES = 4 * 1024 * 1024;
/**
 * The largest event block of neo's stream that is passed on. The largest single event is a text of 64 KiB (up to six times that
 * as escaped JSON); neo keeps a snapshot's items to 1 MiB, so this is about twice the largest block neo sends.
 */
const EVENT_MAX_BYTES = 2 * 1024 * 1024;
const OPEN = 1;

export interface RoomSocketOptions {
	api: DropApi;
	socket: WebSocket;
	grant: string;
	ip: string;
	clock?: () => number;
	/** Tests shorten the idle limit. */
	idleMs?: number;
}

/** What a page may say, and the route of neo it goes to. Anything else closes the socket. */
const ROUTES: Record<string, string> = {
	post: "/room/post",
	signal: "/room/signal",
	direct: "/room/direct",
};

/** Reads the `data:` of each event of a server-sent-event stream; the end or an error of the stream calls `onEnd`. */
function readEvents(
	stream: IncomingMessage,
	onData: (data: string) => void,
	onEnd: () => void,
): void {
	stream.setEncoding("utf8");
	let pending = "";
	stream.on("data", (text: string) => {
		pending += text;
		for (;;) {
			const at = pending.indexOf("\n\n");
			if (at < 0) break;
			const block = pending.slice(0, at);
			pending = pending.slice(at + 2);
			const data = block
				.split("\n")
				.filter((line) => line.startsWith("data: "))
				.map((line) => line.slice(6))
				.join("\n");
			if (data !== "") onData(data);
		}
		if (pending.length > EVENT_MAX_BYTES) stream.destroy();
	});
	stream.on("end", onEnd);
	stream.on("close", onEnd);
	stream.on("error", onEnd);
}

/**
 * Starts relaying for one page. neo's room stream goes to the socket as it comes (every message is one event as JSON); the page's
 * messages (`post`, `signal`, `direct`, `ping`) go to neo's routes one after the other. The socket ends when the room does, when
 * the page sends too much, too often or nothing for two minutes, or when neo no longer knows the member.
 */
export async function attachRoomSocket(
	options: RoomSocketOptions,
): Promise<void> {
	const { api, socket, grant, ip } = options;
	const now = options.clock ?? Date.now;
	let over = false;
	let stream: IncomingMessage | undefined;
	let idle: NodeJS.Timeout | undefined;

	const end = (code: number, reason: string) => {
		if (over) return;
		over = true;
		if (idle) clearTimeout(idle);
		stream?.destroy();
		try {
			if (socket.readyState === OPEN) socket.close(code, reason);
			else socket.terminate();
		} catch {
			socket.terminate();
		}
	};
	const send = (text: string) => {
		if (over || socket.readyState !== OPEN) return;
		socket.send(text);
		if (socket.bufferedAmount > WS_BACKLOG_BYTES) end(1013, "too slow");
	};
	const touch = () => {
		if (idle) clearTimeout(idle);
		idle = setTimeout(() => end(1001, "idle"), options.idleMs ?? WS_IDLE_MS);
	};
	touch();

	// What the page sends is read from the first moment (a message that arrives while neo's stream is opening is not lost).
	let chain: Promise<void> = Promise.resolve();
	let windowStart = now();
	let inWindow = 0;
	socket.on("message", (data: Buffer, isBinary: boolean) => {
		if (over) return;
		touch();
		if (isBinary) return end(1003, "text only");
		const t = now();
		if (t - windowStart >= 1000) {
			windowStart = t;
			inWindow = 0;
		}
		if (++inWindow > WS_MESSAGES_PER_SECOND) return end(1008, "too many");
		if (data.length > WS_MESSAGE_MAX_BYTES) return end(1009, "too big");
		let message: { type?: unknown } & Record<string, unknown>;
		try {
			const parsed: unknown = JSON.parse(data.toString("utf8"));
			if (
				typeof parsed !== "object" ||
				parsed === null ||
				Array.isArray(parsed)
			) {
				return end(1003, "bad message");
			}
			message = parsed as typeof message;
		} catch {
			return end(1003, "bad message");
		}
		const type = message.type;
		if (
			type !== "ping" &&
			(typeof type !== "string" || !Object.hasOwn(ROUTES, type))
		) {
			return end(1003, "bad message");
		}
		// One after the other: a post and the signal after it keep their order.
		chain = chain.then(() => relay(type as string, message)).catch(() => {});
	});
	socket.on("close", () => end(1000, "bye"));
	socket.on("error", () => end(1011, "error"));

	/** One of the page's messages to neo. What neo refuses is told to the page (a name and a sentence, never neo's body). */
	async function relay(
		type: string,
		message: Record<string, unknown>,
	): Promise<void> {
		if (over) return;
		const { type: _type, ...body } = message;
		try {
			const up = await api.forward({
				method: "POST",
				path: type === "ping" ? "/room/presence" : (ROUTES[type] as string),
				grant,
				ip,
				timeoutMs: 20_000,
				...(type === "ping"
					? {}
					: {
							headers: { "content-type": "application/json" },
							body: Buffer.from(JSON.stringify(body)),
						}),
			});
			const status = up.statusCode ?? 0;
			const text = await readBounded(up, 64 * 1024);
			if (status === 200) return;
			// A refusal the page can show: "That is more than this room takes", "This room does not allow direct transfers".
			let reason: string | undefined;
			let message2 = "That could not be done.";
			try {
				const json = JSON.parse(text) as { reason?: unknown; error?: unknown };
				if (typeof json.reason === "string") reason = json.reason;
				if (typeof json.error === "string" && json.error.length <= 200) {
					message2 = json.error;
				}
			} catch {
				// not JSON: the generic sentence
			}
			// neo's neutral answer has no reason in it: the room or the member is gone, and there is nothing to tell the page.
			if (reason === undefined) {
				if (status === 404) return end(1008, "not available");
				reason = "refused";
			}
			// a refused post goes back to its sender with its text: the page emptied its box when it sent it
			const text2 = type === "post" ? body.text : undefined;
			send(
				JSON.stringify({
					type: "error",
					for: type,
					reason,
					message: message2,
					...(typeof text2 === "string" ? { text: text2 } : {}),
				}),
			);
		} catch {
			end(1011, "neod did not answer");
		}
	}

	try {
		const up = await api.forward({
			method: "GET",
			path: "/room/events",
			grant,
			ip,
			stream: true,
		});
		if (over) {
			up.destroy();
			return;
		}
		if (up.statusCode !== 200) {
			up.resume();
			// Too many pages are open for this member: the page tries again later. Anything else is a room that is gone.
			return up.statusCode === 429
				? end(1013, "busy")
				: end(1008, "not available");
		}
		stream = up;
		readEvents(
			up,
			(data) => {
				send(data);
				// The room is closed: the page has been told, now the socket ends.
				if (data.startsWith('{"type":"closed"')) end(1000, "closed");
			},
			() => end(1000, "closed"),
		);
	} catch {
		end(1011, "neod did not answer");
	}
}

async function readBounded(
	res: IncomingMessage,
	limit: number,
): Promise<string> {
	const parts: Buffer[] = [];
	let size = 0;
	for await (const piece of res) {
		size += (piece as Buffer).length;
		if (size > limit) {
			res.destroy();
			break;
		}
		parts.push(piece as Buffer);
	}
	return Buffer.concat(parts).toString("utf8");
}
