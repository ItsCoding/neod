import { NeoError } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { toolCaller } from "./caller.js";

// The router caller a tool gets: no `assistant` router by any spelling. Built here over plain objects; the real routers are exercised
// through the service tests.

interface Fake {
	calls: string[];
	makes: number;
}

function setup(fake: Fake) {
	const make = () => {
		fake.makes += 1;
		return {
			machines: {
				list: async (input?: unknown) => {
					fake.calls.push(`list ${JSON.stringify(input)}`);
					return ["vm1"];
				},
				snapshots: {
					revert: async (input: unknown) => {
						fake.calls.push(`revert ${JSON.stringify(input)}`);
						return "reverted";
					},
				},
			},
			docker: {
				logs: {
					stream: async () => {
						fake.calls.push("stream");
						return (async function* () {
							yield "line";
						})();
					},
				},
			},
			assistant: {
				approve: async () => fake.calls.push("approve"),
			},
			_def: { router: true },
			"assistant.approve": async () => fake.calls.push("dotted approve"),
		};
	};
	return toolCaller({ make }) as unknown as ReturnType<typeof make> & {
		machines: { list(input?: unknown): Promise<string[]> };
	};
}
const fresh = (): Fake => ({ calls: [], makes: 0 });

describe("the tools' caller: calls", () => {
	test("a call goes to the router with its input, from a caller made for that call, and returns the result", async () => {
		const fake = fresh();
		const caller = setup(fake);
		expect(await caller.machines.list({ q: 1 })).toEqual(["vm1"]);
		expect(await caller.machines.snapshots.revert({ name: "a" })).toBe(
			"reverted",
		);
		expect(fake.calls).toEqual(['list {"q":1}', 'revert {"name":"a"}']);
		expect(fake.makes).toBe(2);
	});

	test("an error of the call passes through, with no retry", async () => {
		const fake = fresh();
		const caller = toolCaller({
			make: () => ({
				x: {
					y: async () => {
						fake.calls.push("y");
						throw new NeoError("NOT_FOUND", "no such thing");
					},
				},
			}),
		}) as unknown as { x: { y(): Promise<void> } };
		await expect(caller.x.y()).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(fake.calls).toEqual(["y"]);
	});

	test("a subscription is a call too", async () => {
		const caller = setup(fresh());
		const stream = (await caller.docker.logs.stream()) as AsyncIterable<string>;
		const lines: string[] = [];
		for await (const line of stream) lines.push(line);
		expect(lines).toEqual(["line"]);
	});
});

describe("the tools' caller: no controls of the Assistant", () => {
	test("`caller.assistant` is refused, however it is reached", () => {
		const caller = setup(fresh()) as unknown as Record<string, unknown>;
		expect(() => caller.assistant).toThrow(
			"A tool cannot use the Assistant's own controls",
		);
	});

	test("the dotted spelling reaches nothing: caller['assistant.approve'] and any other dotted path are refused before a call", async () => {
		const fake = fresh();
		const caller = setup(fake) as unknown as Record<string, unknown>;
		expect(() => caller["assistant.approve"]).toThrow(
			"A tool cannot use the Assistant's own controls",
		);
		expect(() => caller["assistant.settings.set"]).toThrow(/Assistant/);
		expect(() => caller["machines.snapshots.revert"]).toThrow(
			/not a router path/,
		);
		const machines = caller.machines as Record<string, unknown>;
		expect(() => machines["snapshots.revert"]).toThrow(/not a router path/);
		expect(fake.calls).toEqual([]);
		expect(fake.makes).toBe(0);
	});

	test("`_def` and other private names give no view of the router", () => {
		const caller = setup(fresh()) as unknown as Record<string, unknown>;
		expect(() => caller._def).toThrow(/not a router path/);
		expect(() => caller.__proto__).toThrow();
		expect(() => (caller.machines as Record<string, unknown>)._def).toThrow(
			/not a router path/,
		);
		expect(() => caller.constructor).toThrow();
	});

	test("symbols and `then` answer nothing, so awaiting the caller or logging it is harmless", async () => {
		const caller = setup(fresh()) as unknown as Record<PropertyKey, unknown>;
		expect(caller[Symbol.toPrimitive]).toBeUndefined();
		expect(caller.then).toBeUndefined();
		expect(await Promise.resolve(caller)).toBe(caller);
	});
});
