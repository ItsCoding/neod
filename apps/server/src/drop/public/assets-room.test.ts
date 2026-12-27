import { describe, expect, it, vi } from "vitest";
import { ROOM_SCRIPT } from "./assets-room.js";

// The guest page's room script, run against a small fake page and a fake socket.

class El extends EventTarget {
	children: El[] = [];
	value = "";
	hidden = false;
	disabled = false;
	href = "";
	private text = "";
	get textContent(): string {
		return this.text;
	}
	// as in a browser, a new text takes the place of what was inside
	set textContent(value: string) {
		this.text = value;
		this.children = [];
	}
	className = "";
	scrollTop = 0;
	scrollHeight = 0;
	clientHeight = 0;
	appendChild(child: El) {
		this.children.push(child);
		return child;
	}
	getAttribute() {
		return "/room/abc";
	}
	setAttribute() {}
}

/** All the words of an element and what is in it. */
const words = (el: El): string =>
	[el.textContent, ...el.children.map(words)].filter(Boolean).join(" ");

/**
 * The page after its guest (who gave a name before) is back in the room. `room` answers a look at the room's address.
 */
async function page(
	options: {
		lang?: string;
		room?: () => { status: number; text: () => Promise<string> };
	} = {},
) {
	const els: Record<string, El> = {};
	const at = (id: string) => {
		els[id] ??= new El();
		return els[id];
	};
	const sent: unknown[] = [];
	let socket: Socket | undefined;
	class Socket {
		readyState = 1;
		onmessage?: (m: { data: string }) => void;
		onclose?: (event: { code: number }) => void;
		constructor() {
			socket = this;
		}
		send(data: string) {
			sent.push(JSON.parse(data));
		}
	}
	const documentLike = {
		documentElement: { lang: options.lang ?? "en" },
		getElementById: at,
		createElement: () => new El(),
		addEventListener() {},
	};
	const fetchLike = async (path: string) =>
		path.endsWith("/join")
			? { status: 200, json: async () => ({ member: { label: "Ben" } }) }
			: (options.room?.() ?? { status: 404, text: async () => "" });
	new Function(
		"document",
		"window",
		"sessionStorage",
		"fetch",
		"WebSocket",
		"location",
		ROOM_SCRIPT,
	)(
		documentLike,
		new EventTarget(),
		{ getItem: () => "Ben", setItem() {} },
		fetchLike,
		Socket,
		{ protocol: "https:", host: "neo-host" },
	);
	await vi.waitFor(() => expect(socket?.onmessage).toBeDefined());
	return {
		root: at("room"),
		box: at("room-text"),
		at,
		sent,
		close: (code: number) => socket?.onclose?.({ code }),
		send: () => at("room-send").dispatchEvent(new Event("click")),
		receive: (event: object) =>
			socket?.onmessage?.({ data: JSON.stringify(event) }),
	};
}

const refused = {
	type: "error",
	for: "post",
	reason: "quota",
	message: "That is more than this room takes",
};

const item = (over: object) => ({
	id: "i1",
	kind: "file",
	name: "beach.jpg",
	size: 4_100_000,
	by: "guest",
	label: "Anna",
	createdAt: 1000,
	expiresAt: null,
	kept: false,
	...over,
});

const snapshot = {
	type: "snapshot",
	self: "m1",
	members: [
		{ id: "owner", label: "Owner" },
		{ id: "m2", label: "Anna" },
		{ id: "m1", label: "Ben" },
	],
	items: [
		item({}),
		item({
			id: "i2",
			name: "Invitation.pdf",
			by: "owner",
			label: "Owner",
			size: 310_000,
			createdAt: 2000,
		}),
	],
	directs: [],
};

describe("what a guest reads in a room", () => {
	it("is in the page's language, newest first, with the owner and oneself named for the guest", async () => {
		const p = await page({ lang: "de" });
		p.receive(snapshot);
		expect(p.at("room-members").textContent).toBe(
			"Gerade hier: du, Besitzer, Anna",
		);
		const [first, second] = p.at("room-feed").children;
		expect(words(first as El)).toContain("Invitation.pdf");
		expect(words(first as El)).toContain("Besitzer · 310 kB");
		expect(words(second as El)).toContain("Anna · 4,1 MB");
	});

	it("says the room asks for its password again when it does", async () => {
		const p = await page({
			room: () => ({
				status: 200,
				text: async () => '<form action="/room/abc/password">',
			}),
		});
		p.close(1008);
		await vi.waitFor(() =>
			expect(p.at("room-closed").textContent).toBe(
				"This room now asks for its password again.",
			),
		);
		expect(p.at("room-closed").children[0]?.href).toBe("/room/abc");
		expect(p.at("room-closed").hidden).toBe(false);
	});

	it("says it is not available when the room's address gives nothing", async () => {
		const p = await page({ lang: "de" });
		p.close(1008);
		await vi.waitFor(() =>
			expect(p.at("room-closed").textContent).toBe(
				"Dieser Raum ist nicht mehr verfügbar.",
			),
		);
		expect(p.at("room-closed").children).toHaveLength(0);
	});

	it("says a refused message in the page's language", async () => {
		const p = await page({ lang: "de" });
		p.receive(refused);
		expect(p.at("room-status").textContent).toBe(
			"Mehr nimmt dieser Raum nicht an.",
		);
	});
});

describe("the room page's messages", () => {
	it("tells the direct-mode script when direct mode is turned off", async () => {
		const p = await page();
		const told = vi.fn();
		p.root.addEventListener("room:direct-off", told);
		p.receive({ type: "directOff" });
		expect(told).toHaveBeenCalledTimes(1);
	});

	it("tells the direct-mode script when direct mode is turned on again", async () => {
		const p = await page();
		const told = vi.fn();
		p.root.addEventListener("room:direct-on", told);
		p.receive({ type: "directOn" });
		expect(told).toHaveBeenCalledTimes(1);
	});

	it("puts a refused message back into its box", async () => {
		const p = await page();
		p.box.value = "a long story";
		p.send();
		expect(p.box.value).toBe("");
		p.receive({ ...refused, text: "a long story" });
		expect(p.box.value).toBe("a long story");
	});

	it("keeps what was typed since, below the refused message", async () => {
		const p = await page();
		p.box.value = "first";
		p.send();
		p.box.value = "second";
		p.receive({ ...refused, text: "first" });
		expect(p.box.value).toBe("first\nsecond");
	});
});
