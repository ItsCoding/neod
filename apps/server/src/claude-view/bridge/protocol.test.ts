import { describe, expect, it } from "vitest";
import {
	classifyAck,
	newMessageId,
	POLL_BODY_BYTES,
	parsePoll,
} from "./protocol.js";

const SESSION = "11111111-1111-4111-8111-111111111111";
const base = { v: 1, session: SESSION, state: "idle", paused: false, acks: [] };

describe("classifyAck", () => {
	it("classifies the outcomes of the tmux route", () => {
		for (const held of ["terminal", "unreachable"])
			expect(classifyAck(`held:${held}`)).toEqual({ final: false, held });
		for (const refusedFor of ["dialog-opened", "not-in-prompt", "not-live"])
			expect(classifyAck(`refused:${refusedFor}`)).toEqual({
				final: true,
				state: "refused",
				refusedFor,
			});
		expect(classifyAck("error:unreachable")).toEqual({
			final: true,
			state: "error",
		});
	});

	it("classifies every acknowledgement the mod can send", () => {
		expect(classifyAck("held:draft")).toEqual({ final: false, held: "draft" });
		expect(classifyAck("held:weird")).toEqual({
			final: false,
			held: "unknown",
		});
		expect(classifyAck("held:busy")).toEqual({ final: false, held: "busy" });
		expect(classifyAck("held:waiting")).toEqual({
			final: false,
			held: "waiting",
		});
		expect(classifyAck("held:paused")).toEqual({
			final: false,
			held: "paused",
		});
		expect(classifyAck("held:rate")).toEqual({ final: false, held: "rate" });
		for (const state of ["submitted", "ran", "stopped", "unconfirmed"])
			expect(classifyAck(state)).toEqual({ final: true, state });
		expect(classifyAck("refused:dropped")).toEqual({
			final: true,
			state: "refused",
			refusedFor: "dropped",
		});
		expect(classifyAck("refused:not-busy")).toEqual({
			final: true,
			state: "refused",
			refusedFor: "not-busy",
		});
		expect(classifyAck("refused:whatever")).toEqual({
			final: true,
			state: "refused",
			refusedFor: "kind",
		});
		expect(classifyAck("error:the session was stopped")).toEqual({
			final: true,
			state: "error",
		});
		expect(classifyAck("duplicate")).toBe("duplicate");
		expect(classifyAck("nonsense")).toEqual({ final: true, state: "error" });
	});
});

describe("parsePoll", () => {
	it("parses a good poll", () => {
		expect(
			parsePoll({
				...base,
				state: "busy",
				waitingFor: "permission prompt",
				turn: true,
				mod: "0.2.0",
				acks: [{ id: "s_abc", outcome: "submitted" }],
				commands: [{ name: "usage", description: "Show", source: "builtin" }],
			}),
		).toEqual({
			v: 1,
			session: SESSION,
			state: "busy",
			waitingFor: "permission prompt",
			paused: false,
			turn: true,
			mod: "0.2.0",
			acks: [{ id: "s_abc", outcome: "submitted" }],
			commands: [{ name: "usage", description: "Show", source: "builtin" }],
		});
	});
	it("refuses what is not a v1 poll of a session", () => {
		expect(parsePoll({ ...base, v: 2 })).toBeUndefined();
		expect(parsePoll({ ...base, session: "not-a-uuid" })).toBeUndefined();
		expect(parsePoll({ ...base, session: undefined })).toBeUndefined();
		expect(parsePoll("x")).toBeUndefined();
		expect(parsePoll(null)).toBeUndefined();
		expect(parsePoll([base])).toBeUndefined();
	});
	it("caps and cleans everything a hostile client could send", () => {
		const acks = Array.from({ length: 30 }, (_, i) => ({
			id: `a${i}`,
			outcome: "submitted",
		}));
		expect(parsePoll({ ...base, acks })?.acks).toHaveLength(20);
		const long = parsePoll({
			...base,
			acks: [{ id: "a", outcome: "ran", text: "t".repeat(20_000) }],
		});
		expect(long?.acks[0]?.text).toHaveLength(8_000);
		expect(
			parsePoll({
				...base,
				acks: [{ id: "a", outcome: "e".repeat(500) }],
			})?.acks[0]?.outcome,
		).toHaveLength(200);
		expect(parsePoll({ ...base, state: "frobbing" })?.state).toBe("unknown");
		expect(
			parsePoll({ ...base, waitingFor: "w".repeat(200) })?.waitingFor,
		).toHaveLength(40);
		expect(parsePoll({ ...base, paused: "yes" })?.paused).toBe(false);
		expect(parsePoll({ ...base, mod: "<script>" })?.mod).toBeUndefined();
	});
	it("drops acks with an id the mod could not have", () => {
		const poll = parsePoll({
			...base,
			acks: [
				{ id: "../x", outcome: "submitted" },
				{ id: 4, outcome: "submitted" },
				null,
				{ id: "ok_1", outcome: 7 },
				{ id: "ok_2", outcome: "submitted" },
			],
		});
		expect(poll?.acks).toEqual([{ id: "ok_2", outcome: "submitted" }]);
	});
	it("strips escape sequences and controls from output text but keeps lines", () => {
		const poll = parsePoll({
			...base,
			acks: [
				{
					id: "a",
					outcome: "ran",
					text: "ctx\u001b[31m 12k\u001b[0m\n\tline2\u0007\r\n",
				},
			],
		});
		expect(poll?.acks[0]?.text).toBe("ctx 12k\n\tline2\n\n");
	});
	it("keeps at most 300 commands, drops bad names and cleans descriptions", () => {
		const commands = [
			{ name: "BAD NAME", description: "x", source: "plugin" },
			{
				name: "a",
				description: `a\u001b[31mb${"x".repeat(300)}`,
				source: "plugin",
				plugin: "p",
			},
			...Array.from({ length: 10_000 }, (_, i) => ({
				name: `c${i}`,
				description: "d",
				source: "plugin",
			})),
		];
		const poll = parsePoll({ ...base, commands });
		expect(poll?.commands).toHaveLength(300);
		expect(poll?.commands?.[0]).toEqual({
			name: "a",
			description: `ab${"x".repeat(198)}`,
			source: "plugin",
			plugin: "p",
		});
		expect(JSON.stringify(poll)).not.toContain("\u001b");
		expect(parsePoll({ ...base, commands: "x" })?.commands).toBeUndefined();
	});
	it("knows the body limit", () => {
		expect(POLL_BODY_BYTES).toBe(512 * 1024);
	});
});

describe("message ids", () => {
	it("fit the mod's id pattern and the cancel input's", () => {
		const id = newMessageId();
		expect(id).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
		expect(id).toMatch(/^s_[A-Za-z0-9_-]{22}$/);
		expect(newMessageId()).not.toBe(id);
	});
});
