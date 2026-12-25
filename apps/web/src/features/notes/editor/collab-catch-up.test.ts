// `catchUp` says true only for what a question of its own call was answered with, not for an answer that was on its way.
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { NotesProvider, type SocketLike } from "./collab";
import { FakeNotesServer } from "./test-socket";

let provider: NotesProvider;
afterEach(() => provider.destroy());

/** The server's messages wait until they are let through, in their order. */
function held(server: FakeNotesServer) {
	const waiting: (() => void)[] = [];
	const createSocket = (url: string): SocketLike => {
		const real = server.createSocket(url);
		const socket: SocketLike = {
			binaryType: "arraybuffer",
			get readyState() {
				return real.readyState;
			},
			onopen: null,
			onmessage: null,
			onclose: null,
			onerror: null,
			send: (data) => real.send(data),
			close: (code) => real.close(code),
		};
		real.onopen = (event) => socket.onopen?.(event);
		real.onclose = (event) => socket.onclose?.(event);
		real.onmessage = (event) => {
			waiting.push(() => socket.onmessage?.(event));
		};
		return socket;
	};
	return {
		createSocket,
		next: () => waiting.shift()?.(),
		all: () => {
			while (waiting.length > 0) waiting.shift()?.();
		},
		get waiting() {
			return waiting.length;
		},
	};
}

describe("catching up with the server", () => {
	it("is not done by the answer to a question asked before", async () => {
		const server = new FakeNotesServer();
		const link = held(server);
		const doc = new Y.Doc();
		provider = new NotesProvider({
			doc,
			options: {
				url: "ws://panel/ws/notes/abcdefghij12",
				createSocket: link.createSocket,
			},
		});
		provider.connect();
		await vi.waitFor(() => {
			link.all();
			expect(provider.isSynced).toBe(true);
		});
		link.all();

		const first = provider.catchUp();
		expect(link.waiting).toBeGreaterThan(0);
		// written after the server answered the first question
		server.doc.getText("words").insert(0, "new");
		let second: boolean | undefined;
		void provider.catchUp().then((caught) => {
			second = caught;
		});
		link.next();
		expect(await first).toBe(true);
		await Promise.resolve();
		expect(doc.getText("words").toString()).toBe("");
		expect(second).toBeUndefined();

		await vi.waitFor(
			() => {
				link.all();
				expect(second).toBe(true);
			},
			{ timeout: 4_000 },
		);
		expect(doc.getText("words").toString()).toBe("new");
	});
});
