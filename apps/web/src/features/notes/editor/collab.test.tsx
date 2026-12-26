import { NOTES_CLOSE } from "@neo/shared";
import { act, render, screen } from "@testing-library/react";
import * as decoding from "lib0/decoding";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Awareness } from "y-protocols/awareness";
import * as Y from "yjs";
import {
	type Backoff,
	type CollabState,
	NotesProvider,
	notesSocketUrl,
	type SocketLike,
} from "./collab";
import { CollabBanner, NoteEditor } from "./Editor";
import { installEditorDom } from "./test-dom";
import { FakeNotesServer, type FakeSocket } from "./test-socket";

const NO_JITTER: Backoff = { initialMs: 500, maxMs: 4000, jitter: 0 };

type Peer = {
	doc: Y.Doc;
	awareness: Awareness;
	provider: NotesProvider;
	states: CollabState[];
	text: Y.Text;
	/** Ends the provider and the awareness timers. */
	dispose: () => void;
};

function peer(
	server: FakeNotesServer,
	name = "Mac",
	createSocket: (url: string) => SocketLike = server.createSocket,
): Peer {
	const doc = new Y.Doc();
	const awareness = new Awareness(doc);
	awareness.setLocalStateField("data", { name, color: "#123456" });
	const states: CollabState[] = [];
	const provider = new NotesProvider({
		doc,
		awareness,
		options: {
			url: "ws://panel/ws/notes/abcdefghij12",
			createSocket,
			backoff: NO_JITTER,
			onState: (s) => states.push(s),
		},
	});
	return {
		doc,
		awareness,
		provider,
		states,
		text: doc.getText("t"),
		dispose: () => {
			provider.destroy();
			awareness.destroy();
		},
	};
}

/** Lets the fake server open sockets and deliver the sync messages. */
const settle = async () => {
	for (let i = 0; i < 5; i++) await Promise.resolve();
};

beforeEach(() => {
	vi.useFakeTimers();
});
afterEach(() => {
	vi.useRealTimers();
});

describe("NotesProvider", () => {
	it("derives wss from https and ws from http", () => {
		expect(
			notesSocketUrl("abc", { protocol: "https:", host: "neo.example.org" }),
		).toBe("wss://neo.example.org/ws/notes/abc");
		expect(
			notesSocketUrl("abc", { protocol: "http:", host: "localhost:5173" }),
		).toBe("ws://localhost:5173/ws/notes/abc");
	});

	it("starts connecting and is synced after the server's answer", async () => {
		const server = new FakeNotesServer();
		const a = peer(server);
		expect(a.provider.state).toBe("connecting");
		a.provider.connect();
		await settle();
		expect(a.provider.isConnected).toBe(true);
		expect(a.provider.isSynced).toBe(true);
		expect(a.states).toEqual(["synced"]);
		a.dispose();
	});

	it("converges two devices editing one note", async () => {
		const server = new FakeNotesServer();
		const a = peer(server, "Mac");
		const b = peer(server, "PC");
		a.provider.connect();
		b.provider.connect();
		await settle();
		a.text.insert(0, "hello");
		await settle();
		b.text.insert(5, " world");
		await settle();
		expect(a.text.toString()).toBe("hello world");
		expect(b.text.toString()).toBe("hello world");
		expect(server.doc.getText("t").toString()).toBe("hello world");
		a.dispose();
		b.dispose();
	});

	it("keeps an offline edit and merges it after the reconnect", async () => {
		const server = new FakeNotesServer();
		const a = peer(server, "Mac");
		const b = peer(server, "PC");
		a.provider.connect();
		b.provider.connect();
		await settle();
		a.text.insert(0, "start");
		await settle();

		server.reachable = false;
		server.dropAll(1006);
		expect(a.provider.state).toBe("offline");
		expect(a.provider.isSynced).toBe(false);
		// Both edit; A cannot reach the server.
		a.text.insert(5, " (from A offline)");
		b.text.insert(0, "[B] ");
		await settle();
		expect(a.text.toString()).toBe("start (from A offline)");

		server.reachable = true;
		await vi.advanceTimersByTimeAsync(5000);
		await settle();
		expect(a.provider.state).toBe("synced");
		const merged = a.text.toString();
		expect(merged).toContain("[B] ");
		expect(merged).toContain("(from A offline)");
		expect(b.text.toString()).toBe(merged);
		expect(server.doc.getText("t").toString()).toBe(merged);
		a.dispose();
		b.dispose();
	});

	it("holds a keystroke typed before the server's step 1 was answered, and it still reaches the server", async () => {
		const server = new FakeNotesServer();
		// the sync sub-types the client sends, in order: 0 = step 1, 1 = step 2, 2 = update
		const sent: number[] = [];
		let typed = false;
		let a!: Peer;
		a = peer(server, "Mac", (url) => {
			const socket = server.createSocket(url) as FakeSocket;
			const send = socket.send.bind(socket);
			socket.send = (data: Uint8Array) => {
				const decoder = decoding.createDecoder(data);
				if (decoding.readVarUint(decoder) === 0)
					sent.push(decoding.readVarUint(decoder));
				send(data);
				// the first thing a fresh socket sends is its own step 1: the keystroke lands right after it, before the server's
				if (!typed && sent.length === 1) {
					typed = true;
					a.text.insert(a.text.length, "KEY");
				}
			};
			return socket;
		});
		// edited while offline: the server only gets this inside the step 2
		a.text.insert(0, "offline ");
		a.provider.connect();
		await settle();
		expect(sent[0]).toBe(0);
		// no update frame goes out before the step 2 (an update then would depend on data the server does not have)
		expect(sent.indexOf(2) === -1 || sent.indexOf(2) > sent.indexOf(1)).toBe(
			true,
		);
		expect(sent).toContain(1);
		expect(server.doc.getText("t").toString()).toBe("offline KEY");
		// once the step 1 is answered, later keystrokes go out at once
		a.text.insert(a.text.length, "!");
		await settle();
		expect(sent.at(-1)).toBe(2);
		expect(server.doc.getText("t").toString()).toBe("offline KEY!");
		a.dispose();
	});

	it("retries with a growing delay, capped, and starts over once synced", async () => {
		const server = new FakeNotesServer();
		const baseline = vi.getTimerCount();
		server.refuseWith = 1006;
		const times: number[] = [];
		const a = peer(server, "Mac", (url) => {
			times.push(Date.now());
			return server.createSocket(url);
		});
		a.provider.connect();
		await settle();
		await vi.advanceTimersByTimeAsync(20_000);
		const gaps = times.slice(1).map((t, i) => t - (times[i] ?? t));
		expect(gaps.slice(0, 5)).toEqual([500, 1000, 2000, 4000, 4000]);
		expect(a.provider.state).toBe("offline");

		server.refuseWith = null;
		await vi.advanceTimersByTimeAsync(5000);
		await settle();
		expect(a.provider.state).toBe("synced");

		// A new failure starts at the short delay again.
		times.length = 0;
		server.refuseWith = 1006;
		server.dropAll(1006);
		await vi.advanceTimersByTimeAsync(10_000);
		await settle();
		expect(times.slice(1).map((t, i) => t - (times[i] ?? t))[0]).toBe(1000);
		a.dispose();
		expect(vi.getTimerCount()).toBe(baseline);
	});

	it.each([
		[NOTES_CLOSE.UNAUTHENTICATED, "signed-out"],
		[NOTES_CLOSE.GONE, "gone"],
		[NOTES_CLOSE.TOO_BIG, "too-big"],
		[NOTES_CLOSE.FORBIDDEN, "no-access"],
	] as const)("stops for good on close code %i (%s)", async (code, state) => {
		const server = new FakeNotesServer();
		const a = peer(server);
		a.provider.connect();
		await settle();
		const before = server.sockets.length;
		server.dropAll(code);
		expect(a.provider.state).toBe(state);
		await vi.advanceTimersByTimeAsync(60_000);
		await settle();
		expect(server.sockets.length).toBeLessThanOrEqual(before);
		expect(server.open).toHaveLength(0);
		expect(a.provider.isConnectionPending).toBe(false);
		a.dispose();
	});

	it("shows the other device's name through awareness and forgets it when it leaves", async () => {
		const server = new FakeNotesServer();
		const a = peer(server, "Mac");
		const b = peer(server, "Phone");
		a.provider.connect();
		b.provider.connect();
		await settle();
		const names = () =>
			Array.from(a.awareness.getStates().entries())
				.filter(([client]) => client !== a.doc.clientID)
				.map(([, state]) => (state.data as { name: string }).name);
		expect(names()).toEqual(["Phone"]);
		b.dispose();
		await settle();
		// The server dropped B's socket and removed its state; A heard that.
		expect(names()).toEqual([]);
		a.dispose();
	});

	it("is destroyed cleanly: no socket, no timer, no further sends", async () => {
		const server = new FakeNotesServer();
		const baseline = vi.getTimerCount();
		const a = peer(server);
		a.provider.connect();
		await settle();
		server.reachable = false;
		server.dropAll(1006);
		expect(a.provider.isConnectionPending).toBe(true);
		a.dispose();
		expect(vi.getTimerCount()).toBe(baseline);
		a.text.insert(0, "after destroy");
		await settle();
		expect(server.sockets).toHaveLength(0);
		expect(a.provider.isConnectionPending).toBe(false);
	});
});

describe("CollabBanner", () => {
	it.each([
		["connecting", /Connecting/],
		["offline", /kept on this device/],
		["gone", /moved to the trash or deleted/],
		["signed-out", /Sign in again/],
		["too-big", /too large/],
	] as const)("says what is going on while %s", (state, text) => {
		vi.useRealTimers();
		render(<CollabBanner state={state} />);
		expect(screen.getByText(text)).toBeTruthy();
	});

	it("says it is only in this tab when the device would not store it", () => {
		vi.useRealTimers();
		render(<CollabBanner onlyHere state="offline" />);
		expect(screen.getByText(/only in this tab/)).toBeTruthy();
	});

	it("shows nothing while synced", () => {
		vi.useRealTimers();
		const { container } = render(<CollabBanner state="synced" />);
		expect(container.textContent).toBe("");
	});
});

describe("NoteEditor over the socket", () => {
	beforeEach(() => {
		vi.useRealTimers();
		installEditorDom();
	});

	it("connects, shows the banner states, and leaves nothing behind on unmount (also under StrictMode)", async () => {
		const server = new FakeNotesServer();
		const states: CollabState[] = [];
		const view = render(
			<StrictMode>
				<NoteEditor
					backoff={NO_JITTER}
					createSocket={server.createSocket}
					noteId="abcdefghij12"
					onState={(s) => states.push(s)}
				/>
			</StrictMode>,
		);
		// Generous limits: the whole web suite runs in parallel and the editor is slow to mount then.
		await screen.findByRole(
			"textbox",
			{ name: "Note text" },
			{ timeout: 5000 },
		);
		await vi.waitFor(() => expect(states.at(-1)).toBe("synced"), {
			timeout: 5000,
		});
		expect(server.open.length).toBe(1);
		// The editor wrote its first paragraph into the shared document.
		await vi.waitFor(
			() =>
				expect(server.doc.get("content", Y.XmlText).length).toBeGreaterThan(0),
			{ timeout: 5000 },
		);

		act(() => {
			server.dropAll(1006);
		});
		await vi.waitFor(() => expect(states.at(-1)).toBe("offline"), {
			timeout: 5000,
		});
		expect(screen.getByText("Offline")).toBeTruthy();
		await vi.waitFor(() => expect(states.at(-1)).toBe("synced"), {
			timeout: 5000,
		});

		view.unmount();
		expect(server.open).toHaveLength(0);
		expect(server.sockets).toHaveLength(0);
	}, 30_000);
});
