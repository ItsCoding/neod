import type { TerminalSession } from "@neo/shared";
import { describe, expect, it } from "vitest";
import type { SessionGroup } from "./groups";
import { type SessionEntry, sessionEntries } from "./session-menu";
import { DEVICE, PHONE, session } from "./test-socket";

const group = (over: Partial<SessionGroup> = {}): SessionGroup => ({
	id: "host",
	label: "This host",
	kind: "host",
	state: "online",
	sessions: [],
	ended: 0,
	...over,
});

const entries = (
	s: Partial<TerminalSession> = {},
	over: Partial<Parameters<typeof sessionEntries>[0]> = {},
) =>
	sessionEntries({
		session: session(s),
		group: group(),
		device: DEVICE,
		place: "row",
		newWindow: true,
		...over,
	});
const labels = (list: SessionEntry[]) => list.map((e) => e.label);
const by = (list: SessionEntry[], id: SessionEntry["id"]) =>
	list.find((e) => e.id === id);

describe("sessionEntries", () => {
	it("offers a running session everything but forgetting", () => {
		expect(labels(entries())).toEqual([
			"Open",
			"Open in a new window",
			"Rename…",
			"Detach",
			"Kill session…",
		]);
	});

	it("leaves out what a tab has already, and the window where there are none", () => {
		expect(labels(entries({}, { place: "tab" }))).toEqual([
			"Rename…",
			"Detach",
			"Kill session…",
		]);
		expect(labels(entries({}, { newWindow: false }))).not.toContain(
			"Open in a new window",
		);
	});

	it("has nothing to detach or kill in an ended one, only to remove", () => {
		expect(labels(entries({ state: "ended", controller: null }))).toEqual([
			"Open",
			"Open in a new window",
			"Rename…",
			"Remove",
		]);
	});

	it("asks a machine that does not answer to kill, and can forget the session", () => {
		const down = entries(
			{ target: "dev-box" },
			{ group: group({ id: "dev-box", kind: "vm", state: "unreachable" }) },
		);
		expect(labels(down)).toEqual([
			"Open",
			"Open in a new window",
			"Rename…",
			"Try to kill session…",
			"Forget…",
		]);
		const stopped = entries(
			{ target: "dev-box" },
			{ group: group({ id: "dev-box", kind: "vm", state: "stopped" }) },
		);
		expect(by(stopped, "kill")).toBeUndefined();
		expect(by(stopped, "forget")).toBeDefined();
	});

	it("never forgets a shell that neod holds", () => {
		const kept = entries(
			{ kept: true, target: "srv-0a1b2c3d" },
			{
				group: group({
					id: "srv-0a1b2c3d",
					kind: "server",
					state: "unreachable",
				}),
			},
		);
		expect(by(kept, "forget")).toBeUndefined();
		expect(by(kept, "kill")).toBeDefined();
	});

	it("does not let a tab kill what another device controls", () => {
		const controller = { device: PHONE, attachedAt: 1, lastSeenAt: 2 };
		expect(by(entries({ controller }, { place: "tab" }), "kill")).toMatchObject(
			{ disabled: true, sub: "Controlled by Phone · Safari" },
		);
		expect(by(entries({ controller }), "kill")?.disabled).toBeUndefined();
		expect(by(entries({}, { place: "tab" }), "kill")?.sub).toBe("Asks first");
	});
});
