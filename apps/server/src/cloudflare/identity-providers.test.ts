import { describe, expect, test } from "vitest";
import type { AccessDeps } from "./access.js";
import { listEntries } from "./identity-providers.js";

/** An account whose list of login methods answers `answer`. */
const d = (answer: unknown) =>
	({
		accountId: "account-1",
		guard: { assertAccount: () => {} },
		client: { call: async () => answer },
	}) as unknown as AccessDeps;

const pins = (count: number) =>
	Array.from({ length: count }, (_, i) => ({
		id: `method-${i}`,
		name: "PIN",
		type: "onetimepin",
		config: {},
	}));

// What neod does next depends on what is NOT in this list, so a short or odd one is never taken for all of them.
describe("every login method of the account", () => {
	test("a page that is not full is all of them", async () => {
		await expect(listEntries(d(pins(999)))).resolves.toHaveLength(999);
	});

	test("a full page may have more behind it: an error", async () => {
		await expect(listEntries(d(pins(1000)))).rejects.toThrow(
			"does not understand",
		);
	});

	test.each([
		["nothing", null],
		["an object", { result: [] }],
		["a text", "[]"],
	])("%s instead of a list is an error", async (_name, answer) => {
		await expect(listEntries(d(answer))).rejects.toThrow("does not understand");
	});
});
