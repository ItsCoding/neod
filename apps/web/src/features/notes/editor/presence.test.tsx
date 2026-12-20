import { render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	Awareness,
	applyAwarenessUpdate,
	encodeAwarenessUpdate,
} from "y-protocols/awareness";
import * as Y from "yjs";
import type { Backoff } from "./collab";
import { NoteEditor } from "./Editor";
import {
	groupPeers,
	type Peer,
	peersOf,
	safeColor,
	safeName,
	watchPeers,
} from "./peers";
import { installEditorDom } from "./test-dom";
import { FakeNotesServer } from "./test-socket";

const NO_JITTER: Backoff = { initialMs: 500, maxMs: 4000, jitter: 0 };

/** An awareness whose local state is `state`, and the update that carries it. */
function remote(state: unknown) {
	const other = new Awareness(new Y.Doc());
	other.setLocalState(state as Record<string, unknown>);
	return {
		id: other.clientID,
		update: encodeAwarenessUpdate(other, [other.clientID]),
		dispose: () => other.destroy(),
	};
}

describe("peers of a page", () => {
	it("lists the other connections that introduced themselves, not this one", () => {
		const mine = new Awareness(new Y.Doc());
		mine.setLocalStateField("data", { name: "Mac", color: "#112233" });
		const a = remote({ data: { name: "Phone", color: "#445566" } });
		const b = remote({ cursor: "no data yet" });
		applyAwarenessUpdate(mine, a.update, "test");
		applyAwarenessUpdate(mine, b.update, "test");
		expect(peersOf(mine)).toEqual([
			{ clientId: a.id, name: "Phone", color: "#445566" },
		]);
		mine.destroy();
		a.dispose();
		b.dispose();
	});

	it("does not trust what other devices send: odd colours and names are replaced", () => {
		expect(safeColor("red; background: url(//evil)")).toBe("#7c3aed");
		expect(safeColor("hsl(10 65% 50%)")).toBe("hsl(10 65% 50%)");
		expect(safeColor({})).toBe("#7c3aed");
		expect(safeName("   ")).toBe("Someone");
		expect(safeName(42)).toBe("Someone");
		expect([...safeName("x".repeat(100))]).toHaveLength(24);
	});

	it("shows one chip for a device with several tabs", () => {
		const peers: Peer[] = [
			{ clientId: 1, name: "Mac", color: "#111111" },
			{ clientId: 2, name: "Phone", color: "#222222" },
			{ clientId: 3, name: "Mac", color: "#111111" },
		];
		expect(groupPeers(peers)).toEqual([
			{ name: "Mac", color: "#111111", count: 2 },
			{ name: "Phone", color: "#222222", count: 1 },
		]);
	});

	it("tells when somebody comes and goes, and not when only a cursor moves", () => {
		const mine = new Awareness(new Y.Doc());
		const seen: string[][] = [];
		const stop = watchPeers(mine, (peers) =>
			seen.push(peers.map((p) => p.name)),
		);
		expect(seen).toEqual([[]]);

		const phone = new Awareness(new Y.Doc());
		phone.setLocalState({ data: { name: "Phone", color: "#445566" } });
		applyAwarenessUpdate(
			mine,
			encodeAwarenessUpdate(phone, [phone.clientID]),
			"t",
		);
		expect(seen.at(-1)).toEqual(["Phone"]);

		phone.setLocalState({
			data: { name: "Phone", color: "#445566" },
			selection: { anchor: 1 },
		});
		applyAwarenessUpdate(
			mine,
			encodeAwarenessUpdate(phone, [phone.clientID]),
			"t",
		);
		expect(seen).toHaveLength(2);

		phone.setLocalState(null);
		applyAwarenessUpdate(
			mine,
			encodeAwarenessUpdate(phone, [phone.clientID]),
			"t",
		);
		expect(seen.at(-1)).toEqual([]);

		stop();
		phone.setLocalState({ data: { name: "Again", color: "#445566" } });
		applyAwarenessUpdate(
			mine,
			encodeAwarenessUpdate(phone, [phone.clientID]),
			"t",
		);
		expect(seen.at(-1)).toEqual([]);
		mine.destroy();
		phone.destroy();
	});
});

describe("two devices in one page", () => {
	beforeEach(() => {
		vi.useRealTimers();
		installEditorDom();
	});

	it("each sees the other under its device name, and the other disappears when it leaves", async () => {
		const server = new FakeNotesServer();
		const onMac = vi.fn<(peers: Peer[]) => void>();
		const onPhone = vi.fn<(peers: Peer[]) => void>();
		const mac = render(
			<NoteEditor
				backoff={NO_JITTER}
				createSocket={server.createSocket}
				label="Mac"
				noteId="abcdefghij12"
				onPeers={onMac}
			/>,
		);
		const phone = render(
			<NoteEditor
				backoff={NO_JITTER}
				createSocket={server.createSocket}
				label="Phone"
				noteId="abcdefghij12"
				onPeers={onPhone}
			/>,
		);
		const names = (fn: typeof onMac) =>
			fn.mock.calls.at(-1)?.[0].map((p) => p.name);
		await vi.waitFor(() => expect(names(onMac)).toEqual(["Phone"]), {
			timeout: 8000,
		});
		await vi.waitFor(() => expect(names(onPhone)).toEqual(["Mac"]), {
			timeout: 8000,
		});

		phone.unmount();
		await vi.waitFor(() => expect(names(onMac)).toEqual([]), {
			timeout: 8000,
		});
		mac.unmount();
		expect(server.open).toHaveLength(0);
	}, 30_000);
});
