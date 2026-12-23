// The line protocol of the fixture programs: each prints JSON lines on stdout, takes one command per line on stdin, and
// ends when stdin ends (so that a fixture never outlives the test that started it).
import { createInterface } from "node:readline";

export const say = (message) =>
	process.stdout.write(`${JSON.stringify(message)}\n`);

/** Calls `onLine` for each line on stdin; exits when stdin ends. */
export const commands = (onLine = () => {}) => {
	const lines = createInterface({ input: process.stdin });
	lines.on("line", onLine);
	lines.on("close", () => process.exit(0));
};
