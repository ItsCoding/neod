import { ConsoleTicket } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { ConsoleTickets } from "./tickets.js";

function rig() {
	const clock = { now: 1_000_000 };
	return { clock, tickets: new ConsoleTickets({ clock: () => clock.now }) };
}

describe("ConsoleTickets", () => {
	test("a ticket is 32 random bytes as base64url, the url carries it", () => {
		const { tickets } = rig();
		const t = tickets.issue("s1", "dev-01");
		expect(ConsoleTicket.safeParse(t).success).toBe(true);
		expect(t.url).toBe(`/ws/console/dev-01?ticket=${t.ticket}`);
		expect(tickets.issue("s1", "dev-01").ticket).not.toBe(t.ticket);
	});

	test("the machine name is encoded in the url", () => {
		const { tickets } = rig();
		const t = tickets.issue("s1", "a b/../?x=1&ticket=evil");
		expect(
			t.url.startsWith("/ws/console/a%20b%2F..%2F%3Fx%3D1%26ticket%3Devil?"),
		).toBe(true);
		expect(t.url.split("?")).toHaveLength(2);
	});

	test("single use", () => {
		const { tickets } = rig();
		const t = tickets.issue("s1", "dev-01");
		expect(tickets.consume(t.ticket, "s1", "dev-01")).toBe(true);
		expect(tickets.consume(t.ticket, "s1", "dev-01")).toBe(false);
	});

	test("a wrong session or machine is refused, and the ticket is burnt", () => {
		const { tickets } = rig();
		const a = tickets.issue("s1", "dev-01");
		expect(tickets.consume(a.ticket, "s2", "dev-01")).toBe(false);
		expect(tickets.consume(a.ticket, "s1", "dev-01")).toBe(false);
		const b = tickets.issue("s1", "dev-01");
		expect(tickets.consume(b.ticket, "s1", "dev-02")).toBe(false);
		expect(tickets.consume(b.ticket, "s1", "dev-01")).toBe(false);
	});

	test("an unknown or malformed ticket is refused", () => {
		const { tickets } = rig();
		for (const bad of ["", "x", "A".repeat(43), "__proto__", "constructor"])
			expect(tickets.consume(bad, "s1", "dev-01")).toBe(false);
	});

	test("valid for 30 s, expired at 30 s + 1 ms (fake clock)", () => {
		const { tickets, clock } = rig();
		const live = tickets.issue("s1", "dev-01");
		const late = tickets.issue("s1", "dev-01");
		clock.now += 30_000;
		expect(tickets.consume(live.ticket, "s1", "dev-01")).toBe(true);
		clock.now += 1;
		expect(tickets.consume(late.ticket, "s1", "dev-01")).toBe(false);
	});

	test("expiresAt is the issue time plus 30 s", () => {
		const { tickets, clock } = rig();
		expect(tickets.issue("s1", "dev-01").expiresAt).toBe(clock.now + 30_000);
	});

	test("the 17th open ticket of a session evicts the oldest; other sessions are untouched", () => {
		const { tickets } = rig();
		const other = tickets.issue("s2", "dev-01");
		const first = tickets.issue("s1", "dev-01");
		const rest = Array.from({ length: 15 }, () =>
			tickets.issue("s1", "dev-01"),
		);
		expect(tickets.count("s1")).toBe(16);
		const seventeenth = tickets.issue("s1", "dev-01");
		expect(tickets.count("s1")).toBe(16);
		expect(tickets.consume(first.ticket, "s1", "dev-01")).toBe(false);
		expect(tickets.consume(rest[0]?.ticket ?? "", "s1", "dev-01")).toBe(true);
		expect(tickets.consume(seventeenth.ticket, "s1", "dev-01")).toBe(true);
		expect(tickets.consume(other.ticket, "s2", "dev-01")).toBe(true);
	});

	test("expired tickets do not count against the limit", () => {
		const { tickets, clock } = rig();
		for (let i = 0; i < 16; i++) tickets.issue("s1", "dev-01");
		clock.now += 31_000;
		const fresh = tickets.issue("s1", "dev-01");
		expect(tickets.count("s1")).toBe(1);
		expect(tickets.consume(fresh.ticket, "s1", "dev-01")).toBe(true);
	});
});
