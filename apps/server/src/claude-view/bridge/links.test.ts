import { describe, expect, it } from "vitest";
import { BridgeInbox, type InboxKey } from "./inbox.js";
import { holdLinksWhileOpen } from "./links.js";

const A = "11111111-1111-4111-8111-111111111111";
const K: InboxKey = { target: "host", claudeSession: A };

function setup() {
	let now = 1_000_000;
	const inbox = new BridgeInbox({ now: () => now });
	const held = new Map<string, number>();
	const hub = {
		acquire: (target: string) => {
			held.set(target, (held.get(target) ?? 0) + 1);
			return () => held.set(target, (held.get(target) ?? 1) - 1);
		},
	};
	const stop = holdLinksWhileOpen(inbox, hub);
	const req = (acks: { id: string; outcome: string }[] = []) => ({
		v: 1 as const,
		session: A,
		state: "idle" as const,
		paused: false,
		acks,
	});
	return {
		inbox,
		held,
		stop,
		req,
		advance: (ms: number) => {
			now += ms;
		},
	};
}

describe("the link of a machine stays open while something waits for it", () => {
	it("holds the link from the first open message until the last one is settled", () => {
		const { inbox, held, req } = setup();
		const a = inbox.enqueue(K, {
			kind: "prompt",
			text: "x",
			clientId: "c1",
			owner: "o",
			audit: {},
		});
		expect(held.get("host")).toBe(1);
		inbox.poll("host", req());
		inbox.poll("host", req([{ id: a.id, outcome: "held:busy" }]));
		expect(held.get("host")).toBe(1); // held while Claude works: the view may be long closed
		inbox.poll("host", req([{ id: a.id, outcome: "submitted" }]));
		expect(held.get("host")).toBe(0);
	});

	it("holds it once for several messages, and not for another machine", () => {
		const { inbox, held } = setup();
		for (const n of [1, 2])
			inbox.enqueue(K, {
				kind: "prompt",
				text: "x",
				clientId: `c${n}`,
				owner: "o",
				audit: {},
			});
		expect(held.get("host")).toBe(1);
		expect(held.get("vm")).toBeUndefined();
	});

	it("lets go when the messages expire", () => {
		const { inbox, held, advance } = setup();
		inbox.enqueue(K, {
			kind: "prompt",
			text: "x",
			clientId: "c1",
			owner: "o",
			audit: {},
		});
		advance(31 * 60_000);
		inbox.sweep();
		expect(held.get("host")).toBe(0);
	});

	it("lets go of everything when stopped", () => {
		const { inbox, held, stop } = setup();
		inbox.enqueue(K, {
			kind: "prompt",
			text: "x",
			clientId: "c1",
			owner: "o",
			audit: {},
		});
		stop();
		expect(held.get("host")).toBe(0);
	});
});
