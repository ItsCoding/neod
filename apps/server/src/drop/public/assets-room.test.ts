import { describe, expect, it, vi } from "vitest";
import { ROOM_SCRIPT } from "./assets-room.js";

// The guest page's room script, run against a small fake page and a fake socket.

class El extends EventTarget {
	children: El[] = [];
	value = "";
	hidden = false;
	disabled = false;
	textContent = "";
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

/** The page after its guest (who gave a name before) is back in the room. */
async function page() {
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
		constructor() {
			socket = this;
		}
		send(data: string) {
			sent.push(JSON.parse(data));
		}
	}
	const documentLike = {
		getElementById: at,
		createElement: () => new El(),
		addEventListener() {},
	};
	const fetchLike = async () => ({
		status: 200,
		json: async () => ({ member: { label: "Ben" } }),
	});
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
		sent,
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
