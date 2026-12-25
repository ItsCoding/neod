import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	ASK_AFTER_MS,
	createMockServerApprovals,
} from "./claude-server-approvals.js";

const A = "192.168.1.50";
const SID = "11111111-1111-4111-8111-111111111111";
const ARM = 'd="$b/approve/arm"';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("the pretend saved server's approvals", () => {
	it("answers neod's ping and asks once after a session was switched on, over that server's listener only", () => {
		const mock = createMockServerApprovals();
		const said: string[] = [];
		const other: string[] = [];
		const gone = mock.listener(A, (line) => said.push(line));
		mock.listener("192.168.1.51", (line) => other.push(line));
		mock.script(A, 'printf \'{"v":1,"ping":"%s"}\'', ["abcd"]);
		expect(said).toEqual(['e 1 {"v":1,"ping":"abcd"}']);

		mock.script(A, ARM, ["sync", SID]);
		mock.script(A, ARM, ["sync", SID]);
		vi.advanceTimersByTime(ASK_AFTER_MS);
		expect(said).toHaveLength(2);
		const [, n = "", line = ""] = /^q (\d+) (.*)$/.exec(said[1] ?? "") ?? [];
		expect(Number(n)).toBeGreaterThan(1);
		expect(JSON.parse(line)).toMatchObject({
			session: SID,
			event: "PermissionRequest",
		});

		// switched off and on again: it asks again, under a higher number
		mock.script(A, ARM, ["sync"]);
		mock.script(A, ARM, ["sync", SID]);
		vi.advanceTimersByTime(ASK_AFTER_MS);
		expect(Number(said[2]?.split(" ")[1])).toBeGreaterThan(Number(n));
		expect(other).toEqual([]);

		gone();
		mock.script(A, 'printf \'{"v":1,"ping":"%s"}\'', ["efgh"]);
		expect(said).toHaveLength(3);
	});
});
