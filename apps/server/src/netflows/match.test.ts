import { dnsMessage } from "@neo/host";
import { describe, expect, test } from "vitest";
import { DnsMatcher } from "./match.js";
import { parseDns } from "./parse/dns.js";

const CLIENT = {
	srcIp: "172.21.0.2",
	srcPort: 40000,
	dstIp: "192.168.1.1",
	dstPort: 53,
};
const BACK = {
	srcIp: "192.168.1.1",
	srcPort: 53,
	dstIp: "172.21.0.2",
	dstPort: 40000,
};

const query = (
	id: number,
	name = "api.github.com",
	type: "A" | "AAAA" = "A",
) => {
	const m = parseDns(
		dnsMessage({ id, qr: false, questions: [{ name, type }] }),
	);
	if (!m) throw new Error("bad query");
	return m;
};
const answer = (
	id: number,
	answers: { name: string; type: "A" | "AAAA" | "CNAME"; data: string }[],
	name = "api.github.com",
	type: "A" | "AAAA" = "A",
) => {
	const m = parseDns(
		dnsMessage({
			id,
			qr: true,
			questions: [{ name, type }],
			answers: answers.map((a) => ({ ...a, ttl: 60 })),
		}),
	);
	if (!m) throw new Error("bad answer");
	return m;
};

describe("DnsMatcher", () => {
	test("an answer that follows its query gives the name for each address, and says who asked", () => {
		const m = new DnsMatcher();
		m.query(CLIENT, query(7), 1_000);
		const got = m.answer(
			BACK,
			answer(7, [
				{ name: "api.github.com", type: "A", data: "140.82.121.5" },
				{ name: "api.github.com", type: "A", data: "140.82.121.6" },
			]),
			1_100,
		);
		expect(got).toEqual([
			{
				ip: "140.82.121.5",
				name: "api.github.com",
				ttl: 60,
				queriedBy: "172.21.0.2",
			},
			{
				ip: "140.82.121.6",
				name: "api.github.com",
				ttl: 60,
				queriedBy: "172.21.0.2",
			},
		]);
		expect(m.unmatched).toBe(0);
	});

	test("the name is the one that was asked, also when the answer goes through CNAMEs", () => {
		const m = new DnsMatcher();
		m.query(CLIENT, query(8, "www.github.com"), 0);
		const got = m.answer(
			BACK,
			answer(
				8,
				[
					{ name: "www.github.com", type: "CNAME", data: "github.com" },
					{ name: "github.com", type: "A", data: "140.82.121.4" },
				],
				"www.github.com",
			),
			10,
		);
		expect(got).toEqual([
			{
				ip: "140.82.121.4",
				name: "www.github.com",
				ttl: 60,
				queriedBy: "172.21.0.2",
			},
		]);
	});

	test("an address for some other name in the answer is not taken", () => {
		const m = new DnsMatcher();
		m.query(CLIENT, query(9), 0);
		const got = m.answer(
			BACK,
			answer(9, [
				{ name: "api.github.com", type: "A", data: "1.2.3.4" },
				{ name: "update.microsoft.com", type: "A", data: "6.6.6.6" },
			]),
			10,
		);
		expect(got?.map((g) => g.ip)).toEqual(["1.2.3.4"]);
	});

	test("an answer with no query, another id, another port or another resolver is dropped and counted", () => {
		const a = [{ name: "api.github.com", type: "A" as const, data: "1.2.3.4" }];
		const m = new DnsMatcher();
		expect(m.answer(BACK, answer(7, a), 0)).toBeNull();
		m.query(CLIENT, query(7), 0);
		expect(m.answer(BACK, answer(8, a), 10)).toBeNull();
		expect(m.answer({ ...BACK, dstPort: 40001 }, answer(7, a), 10)).toBeNull();
		expect(
			m.answer({ ...BACK, srcIp: "6.6.6.6" }, answer(7, a), 10),
		).toBeNull();
		expect(m.unmatched).toBe(4);
		expect(m.answer(BACK, answer(7, a), 20)).not.toBeNull();
	});

	test("an answer to another question than the one asked is dropped", () => {
		const m = new DnsMatcher();
		m.query(CLIENT, query(7, "api.github.com"), 0);
		expect(
			m.answer(
				BACK,
				answer(
					7,
					[{ name: "evil.example", type: "A", data: "6.6.6.6" }],
					"evil.example",
				),
				10,
			),
		).toBeNull();
		expect(
			m.answer(
				BACK,
				answer(
					7,
					[{ name: "api.github.com", type: "AAAA", data: "2001:db8::1" }],
					"api.github.com",
					"AAAA",
				),
				10,
			),
		).toBeNull();
	});

	test("an answer later than 5 seconds is dropped", () => {
		const m = new DnsMatcher();
		m.query(CLIENT, query(7), 0);
		expect(
			m.answer(
				BACK,
				answer(7, [{ name: "api.github.com", type: "A", data: "1.2.3.4" }]),
				5_001,
			),
		).toBeNull();
	});

	test("an empty answer matches and gives no names; a second copy of the same answer (seen on two interfaces) matches again", () => {
		const m = new DnsMatcher();
		m.query(CLIENT, query(7), 0);
		expect(m.answer(BACK, answer(7, []), 10)).toEqual([]);
		const a = [{ name: "api.github.com", type: "A" as const, data: "1.2.3.4" }];
		expect(m.answer(BACK, answer(7, a), 20)).toHaveLength(1);
		expect(m.answer(BACK, answer(7, a), 30)).toHaveLength(1);
	});

	test("a query is not an answer and an answer is not a query", () => {
		const m = new DnsMatcher();
		m.query(CLIENT, answer(7, []), 0);
		expect(m.size).toBe(0);
		expect(m.answer(BACK, query(7), 0)).toBeNull();
	});

	test("waiting queries are capped; the oldest goes first and is counted", () => {
		const m = new DnsMatcher(5_000, 3);
		for (let i = 1; i <= 5; i++)
			m.query({ ...CLIENT, srcPort: 40000 + i }, query(i), i);
		expect(m.size).toBe(3);
		expect(m.evicted).toBe(2);
	});

	test("ttl is capped at a day", () => {
		const m = new DnsMatcher();
		m.query(CLIENT, query(7), 0);
		const big = parseDns(
			dnsMessage({
				id: 7,
				qr: true,
				questions: [{ name: "api.github.com", type: "A" }],
				answers: [
					{
						name: "api.github.com",
						type: "A",
						ttl: 4_000_000_000,
						data: "1.2.3.4",
					},
				],
			}),
		);
		expect(big && m.answer(BACK, big, 10)?.[0]?.ttl).toBe(86_400);
	});
});
