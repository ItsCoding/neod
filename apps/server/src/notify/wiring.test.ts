import { describe, expect, test, vi } from "vitest";
import { DEFAULT_VAPID_SUBJECT } from "./webpush.js";
import { createNotify, type NotifyWiring } from "./wiring.js";

type Deps = { subject?: () => string };
const made = vi.hoisted(() => [] as unknown[]);

vi.mock("./service.js", () => ({
	NotifyService: class {
		constructor(deps: unknown) {
			made.push(deps);
		}
	},
}));

/** The VAPID `sub` the panel answering on these origins puts into its push messages. */
function subjectOf(origins: string[]): string | undefined {
	made.length = 0;
	createNotify({
		db: {},
		secrets: {},
		clock: () => 0,
		origins,
	} as unknown as NotifyWiring);
	return (made[0] as Deps).subject?.();
}

describe("the subject of a push", () => {
	test("is the panel's first https origin", () => {
		expect(
			subjectOf([
				"http://192.168.1.10:3000",
				"https://neo.example.com",
				"https://neo-host.example-tailnet.ts.net",
			]),
		).toBe("https://neo.example.com");
	});

	test("is the default for a panel without one", () => {
		expect(subjectOf(["http://neo-host.example.com:3000"])).toBe(
			DEFAULT_VAPID_SUBJECT,
		);
		expect(subjectOf([])).toBe(DEFAULT_VAPID_SUBJECT);
	});
});
