import { expect, test } from "vitest";
import { Deployer } from "./deploy.js";
import type { StackRow } from "./store.js";

test("a stack stays marked as starting until the last of two calls is through", async () => {
	const held: Array<(why: Error) => void> = [];
	// (each call is held at the box's gate, before anything is written)
	const deployer = new Deployer({
		busy: () => undefined,
		putBackDone: async () => {},
		gate: () => new Promise<void>((_, reject) => held.push(reject)),
	} as never);
	const row = { name: "mine" } as StackRow;
	const start = () =>
		deployer.start(row, { trigger: "manual" } as never).catch(() => "stopped");

	const first = start();
	const second = start();
	await new Promise((done) => setImmediate(done));
	expect(held).toHaveLength(2);

	held[0]?.(new Error("stop"));
	await first;
	expect(deployer.isStarting("mine")).toBe(true);
	held[1]?.(new Error("stop"));
	await second;
	expect(deployer.isStarting("mine")).toBe(false);
});
