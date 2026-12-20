import { afterEach, expect, test, vi } from "vitest";
import { installRandomUUID } from "./uuid-polyfill";

afterEach(() => vi.unstubAllGlobals());

test("fills in crypto.randomUUID where the page is not a secure context", () => {
	vi.stubGlobal("crypto", {
		getRandomValues: globalThis.crypto.getRandomValues.bind(globalThis.crypto),
	});
	installRandomUUID();
	const a = crypto.randomUUID();
	expect(a).toMatch(
		/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
	);
	expect(crypto.randomUUID()).not.toBe(a);
});
