import { afterEach, describe, expect, it, vi } from "vitest";
import { createHttpTransport, type SendBody } from "./http";

// What a message of the chat puts on the wire: the server keeps what was pasted beside the text, and takes a message without
// that note as pasted as a whole.

const sent = async (body: SendBody) => {
	const fetched = vi.fn(
		async (_url: unknown, _init?: RequestInit) =>
			new Response("data: [DONE]\n\n"),
	);
	vi.stubGlobal("fetch", fetched);
	await createHttpTransport("chat-1").sendMessages({
		chatId: "chat-1",
		trigger: "submit-message",
		messageId: undefined,
		abortSignal: undefined,
		messages: [
			{ id: "m1", role: "user", parts: [{ type: "text", text: "move haos" }] },
		],
		body,
	});
	return JSON.parse(String(fetched.mock.calls[0]?.[1]?.body));
};

describe("a message on its way to the server", () => {
	afterEach(() => vi.unstubAllGlobals());

	it("says what of its text was pasted, also when nothing was", async () => {
		expect(await sent({ pasted: [] })).toEqual({
			text: "move haos",
			pasted: [],
		});
		expect(await sent({ pasted: [{ at: 5, text: "haos" }] })).toEqual({
			text: "move haos",
			pasted: [{ at: 5, text: "haos" }],
		});
	});

	it("says nothing of it when the composer did not, or has more pieces than the server takes", async () => {
		expect(await sent({})).toEqual({ text: "move haos" });
		const many = Array.from({ length: 201 }, () => ({ at: 0, text: "m" }));
		expect(await sent({ pasted: many })).toEqual({ text: "move haos" });
	});
});
