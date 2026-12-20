import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { forkChild } from "./supervisor.js";

// The parser child as a real process: the compiled file of this build (`pnpm exec tsc -b` makes it). It has no units to
// connect to here, so it says its sources are missing, and it ends when it is told to.
const built = fileURLToPath(
	new URL("../../dist/netflows/child.js", import.meta.url),
);

describe.skipIf(!existsSync(built))("forkChild", () => {
	test("starts the child, hears from it, and stops it", async () => {
		const child = forkChild(built);
		const messages: unknown[] = [];
		child.onMessage((m) => messages.push(m));
		const exited = new Promise<string>((resolve) => child.onExit(resolve));
		const start = Date.now();
		while (messages.length < 3 && Date.now() - start < 10_000)
			await new Promise((r) => setTimeout(r, 20));
		expect(messages).toContainEqual({
			t: "source",
			kind: "ct",
			state: "missing",
		});
		child.send({ t: "stop" });
		expect(await exited).toBe("exit 0");
	});
});
