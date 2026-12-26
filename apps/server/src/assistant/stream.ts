import type { AssistantDataPart } from "@neo/shared";
import { pipeUIMessageStreamToResponse, type UIMessageChunk } from "ai";
import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import type { FollowSocket } from "../access/follow.js";
import type { FilesGateDeps } from "../files/gate.js";
import { notesGate } from "../notes/gate.js";
import { ATTACH } from "./attachments/kinds.js";
import type { AssistantService, RunOwner, SendRefusal } from "./service.js";

// The chat stream is the one chat route that is not tRPC (spec 3, 4): `POST /api/assistant/chats/:id/messages`, answered with the AI
// SDK's UI message stream. It is behind the session cookie, the Host check and the Origin allow-list that `app.ts` applies to every
// non-GET request, and the CSRF header (`notesGate`). Its body is validated here.

/** Well inside the idle timeout of browsers and proxies. */
const KEEP_ALIVE_MS = 15_000;

const Body = z
	.object({
		text: z.string().trim().min(1).max(100_000).optional(),
		/** What of the text came in by paste or drop, as the composer noted it; absent: the client does not say. */
		pasted: z
			.array(
				z.strictObject({
					at: z.number().int().nonnegative(),
					text: z.string().max(100_000),
				}),
			)
			.max(200)
			.optional(),
		parentId: z.string().min(1).max(64).nullable().optional(),
		/** The waiting files of this chat that the message carries. A message needs a text or a file. */
		attachments: z
			.array(z.string().min(1).max(64))
			.max(ATTACH.perMessage)
			.optional(),
	})
	.refine(
		(body) =>
			body.text !== undefined ||
			body.parentId !== undefined ||
			(body.attachments?.length ?? 0) > 0,
		"text, parentId or an attachment is required",
	);

/**
 * The stream of one run as the browser reads it: what the runner streams, with the data parts of the run (state, cost, steps,
 * console actions) put in between. It is made before the turn starts, so the first state part has a place to go; parts that arrive
 * before the runner's first chunk wait for it (the page reads `start` first).
 *
 * The runner's stream is read to its end whether or not a browser reads this one: a run continues when the browser closes, and an
 * unread branch would pile up in memory (the R1 hand-off M7). When the browser leaves, `detach` drops what it would have got.
 */
export function createChannel(options: { attached: boolean }) {
	let controller: ReadableStreamDefaultController<UIMessageChunk> | undefined;
	let attached = options.attached;
	let closed = false;
	let started = false;
	const before: UIMessageChunk[] = [];
	const stream = new ReadableStream<UIMessageChunk>({
		start(c) {
			controller = c;
		},
		cancel() {
			attached = false;
		},
	});
	const enqueue = (chunk: UIMessageChunk) => {
		if (!attached || closed || !controller) return;
		try {
			controller.enqueue(chunk);
		} catch {
			// The browser's side is closed: nothing to do, the run goes on.
			attached = false;
		}
	};
	return {
		stream,
		/** Whether a browser is still reading. */
		attached: () => attached,
		/** The browser left (or never came): the run goes on, what it would have read is dropped. */
		detach() {
			attached = false;
		},
		/** A data part of the run. Before the runner's first chunk it waits. */
		push(part: AssistantDataPart) {
			const chunk = part as unknown as UIMessageChunk;
			if (started) enqueue(chunk);
			else if (attached) before.push(chunk);
		},
		/** Reads the runner's stream to its end, passing every chunk on while a browser reads. Never rejects. */
		async pump(source: ReadableStream<UIMessageChunk>): Promise<void> {
			const reader = source.getReader();
			try {
				for (;;) {
					const { done, value } = await reader.read();
					if (done) break;
					enqueue(value);
					if (!started) {
						started = true;
						for (const chunk of before.splice(0)) enqueue(chunk);
					}
				}
			} catch {
				// A broken stream ends the pump; the turn's own outcome says how the run ended.
			} finally {
				started = true;
				for (const chunk of before.splice(0)) enqueue(chunk);
			}
		},
		/** The response ends: after the turn is stored, so the page can reload the chat the moment it ends. */
		close(errorText?: string) {
			if (closed) return;
			if (errorText) enqueue({ type: "error", errorText });
			closed = true;
			try {
				controller?.close();
			} catch {
				// Already closed by the browser's cancel.
			}
		},
	};
}

export type Channel = ReturnType<typeof createChannel>;

/**
 * A refused send: `{ error: { code, message } }`, so the page maps `code` to its own wording and keeps the owner's text. The message is
 * a fixed sentence (or, for a body that is not valid, the first schema message), never a raw error or the request.
 */
function refuse(
	reply: FastifyReply,
	status: number,
	code: SendRefusal | "unauthorized" | "forbidden" | "csrf" | "not_enabled",
	message: string,
) {
	return reply.code(status).send({ error: { code, message } });
}

export interface StreamRouteDeps extends FilesGateDeps {
	service: AssistantService;
	/** The owner of a request: its session as the run will act through it. */
	ownerOf(request: import("fastify").FastifyRequest): RunOwner;
	enabled(): boolean;
	keepAliveMs?: number;
	/** Holds the answer against the access policy, as long as it is being sent. Absent in tests of the route alone. */
	follow?: FollowSocket | undefined;
}

export function registerChatStream(
	app: FastifyInstance,
	deps: StreamRouteDeps,
): void {
	app.post("/api/assistant/chats/:id/messages", async (request, reply) => {
		if (!deps.enabled())
			return refuse(reply, 404, "not_enabled", "The Assistant is not enabled");
		// The session, the Origin and the CSRF token, before anything of the body is looked at.
		const decision = notesGate(deps, request, { mutating: true });
		if (!decision.ok)
			return refuse(
				reply,
				decision.status,
				decision.status === 401
					? "unauthorized"
					: decision.error.startsWith("CSRF")
						? "csrf"
						: "forbidden",
				decision.error,
			);
		const id = z
			.string()
			.min(1)
			.max(64)
			.safeParse((request.params as { id?: unknown }).id);
		if (!id.success)
			return refuse(reply, 400, "invalid", "The chat id is not valid");
		const body = Body.safeParse(request.body ?? {});
		if (!body.success)
			return refuse(
				reply,
				400,
				"invalid",
				body.error.issues[0]?.message ?? "Invalid request",
			);

		const started = await deps.service.startRun({
			chatId: id.data,
			...(body.data.text !== undefined && { text: body.data.text }),
			...(body.data.pasted !== undefined && { pasted: body.data.pasted }),
			...(body.data.parentId !== undefined && { parentId: body.data.parentId }),
			attachmentIds: body.data.attachments ?? [],
			owner: deps.ownerOf(request),
		});
		if (!started.ok)
			return refuse(reply, started.status, started.code, started.error);

		// The response ends when the turn is stored. A closed connection does not stop the run: the channel reads the runner's stream
		// to its end, the turn is stored, and the page finds it by asking again.
		reply.hijack();
		// what may no longer watch is cut off like a browser that went away: the run goes on
		const release = deps.follow?.(request.raw, () => reply.raw.destroy());
		reply.raw.once("close", () => {
			release?.();
			started.detach();
		});
		await pipeUIMessageStreamToResponse({
			response: reply.raw,
			stream: started.stream,
			keepAliveMs: deps.keepAliveMs ?? KEEP_ALIVE_MS,
			headers: {
				"cache-control": "no-store",
				"x-content-type-options": "nosniff",
			},
		}).catch((error: unknown) => {
			// A write to a response the browser has closed fails, and the run goes on all the same. Any other failure is logged.
			if (reply.raw.destroyed) return;
			request.log.error(
				{ name: error instanceof Error ? error.name : "unknown" },
				"the assistant stream could not be written",
			);
		});
		started.detach();
	});
}
