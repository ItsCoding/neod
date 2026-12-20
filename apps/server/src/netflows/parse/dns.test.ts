import { dnsMessage } from "@neo/host";
import { describe, expect, test } from "vitest";
import { dnsOverTcp, parseDns } from "./dns.js";
import { parsePacket } from "./packet.js";
import { fixtureRecords } from "./test-support.js";

describe("parseDns", () => {
	test("the recorded queries and answers: A with two addresses, CNAME then A, an empty AAAA answer", () => {
		const dns = fixtureRecords("any-dns-tls.pcap")
			.map(parsePacket)
			.filter((p) => p?.proto === 17)
			.map((p) => (p ? parseDns(p.payload) : null));
		expect(dns.every((d) => d !== null)).toBe(true);
		const [q1, a1, , aaaaEmpty, , cname] = dns;
		expect(q1).toMatchObject({
			qr: false,
			questions: [{ name: "example.org", type: 1 }],
			answers: [],
		});
		expect(a1?.qr).toBe(true);
		expect(a1?.id).toBe(q1?.id);
		expect(a1?.answers.map((a) => a.addr)).toEqual([
			"172.66.157.237",
			"104.20.26.136",
		]);
		expect(aaaaEmpty?.answers).toEqual([]);
		expect(cname?.answers[0]).toMatchObject({
			name: "www.github.com",
			cname: "github.com",
		});
		expect(cname?.answers[1]).toMatchObject({
			name: "github.com",
			addr: "140.82.121.4",
			type: 1,
		});
	});

	test("a built message round-trips: lower-cased names, AAAA addresses, ttl", () => {
		const m = parseDns(
			dnsMessage({
				id: 0xbeef,
				qr: true,
				questions: [{ name: "Example.ORG", type: "AAAA" }],
				answers: [
					{
						name: "Example.ORG",
						type: "AAAA",
						ttl: 300,
						data: "2606:4700::6810:84e5",
					},
				],
			}),
		);
		expect(m).toEqual({
			id: 0xbeef,
			qr: true,
			rcode: 0,
			questions: [{ name: "example.org", type: 28 }],
			answers: [
				{
					name: "example.org",
					type: 28,
					ttl: 300,
					addr: "2606:4700::6810:84e5",
				},
			],
		});
	});

	test("a name compressed with a pointer is followed", () => {
		const base = dnsMessage({
			id: 1,
			qr: true,
			questions: [{ name: "a.example.org", type: "A" }],
			answers: [{ name: "a.example.org", type: "A", ttl: 5, data: "1.2.3.4" }],
		});
		// replace the answer's name (bytes 12+13+4 .. ) by a pointer to offset 12
		const nameLength = "a.example.org".length + 2;
		const answerStart = 12 + nameLength + 4;
		const compressed = Buffer.concat([
			base.subarray(0, answerStart),
			Buffer.from([0xc0, 0x0c]),
			base.subarray(answerStart + nameLength),
		]);
		expect(parseDns(compressed)?.answers[0]).toMatchObject({
			name: "a.example.org",
			addr: "1.2.3.4",
		});
	});

	test("a compression loop (a pointer to itself, or two that point at each other) is refused", () => {
		const header = Buffer.alloc(12);
		header.writeUInt16BE(1, 4);
		const self = Buffer.concat([header, Buffer.from([0xc0, 12, 0, 1, 0, 1])]);
		expect(parseDns(self)).toBeNull();
		const pair = Buffer.concat([
			header,
			Buffer.from([0xc0, 14, 0xc0, 12, 0, 1, 0, 1]),
		]);
		expect(parseDns(pair)).toBeNull();
	});

	test("more than 16 pointer hops is refused even when the chain ends", () => {
		const header = Buffer.alloc(12);
		header.writeUInt16BE(1, 4);
		// 20 pointers in a row, each to the next, the last to a root label
		const pointers: number[] = [];
		for (let i = 0; i < 20; i++) pointers.push(0xc0, 12 + (i + 1) * 2);
		const chain = Buffer.concat([
			header,
			Buffer.from(pointers),
			Buffer.from([0, 0, 1, 0, 1]),
		]);
		expect(parseDns(chain)).toBeNull();
		// 10 hops are fine
		const ok: number[] = [];
		for (let i = 0; i < 10; i++) ok.push(0xc0, 12 + (i + 1) * 2);
		const fine = Buffer.concat([
			header,
			Buffer.from(ok),
			Buffer.from([0, 0, 1, 0, 1]),
		]);
		expect(parseDns(fine)?.questions[0]?.name).toBe("");
	});

	test("a pointer past the end of the message is refused", () => {
		const header = Buffer.alloc(12);
		header.writeUInt16BE(1, 4);
		expect(
			parseDns(Buffer.concat([header, Buffer.from([0xc0, 200, 0, 1, 0, 1])])),
		).toBeNull();
	});

	test("a name of 256 bytes on the wire is refused, one of 255 is read", () => {
		const header = Buffer.alloc(12);
		header.writeUInt16BE(1, 4);
		const label = (n: number) =>
			Buffer.concat([Buffer.from([n]), Buffer.alloc(n, 0x61)]);
		const tail = Buffer.from([0, 0, 1, 0, 1]);
		// 4 labels of 63 = 4*64 = 256 bytes + root
		const tooLong = Buffer.concat([
			header,
			label(63),
			label(63),
			label(63),
			label(63),
			tail,
		]);
		expect(parseDns(tooLong)).toBeNull();
		// 3 x 63 + 1 x 61 = 192 + 62 = 254 + root = 255
		const longest = Buffer.concat([
			header,
			label(63),
			label(63),
			label(63),
			label(61),
			tail,
		]);
		expect(parseDns(longest)?.questions[0]?.name.length).toBe(63 * 3 + 61 + 3);
	});

	test("a label that is not a hostname label, a reserved label type, and a cut label are refused", () => {
		const header = Buffer.alloc(12);
		header.writeUInt16BE(1, 4);
		const tail = Buffer.from([0, 0, 1, 0, 1]);
		expect(
			parseDns(
				Buffer.concat([header, Buffer.from([3, 0x61, 0x0a, 0x62]), tail]),
			),
		).toBeNull();
		expect(
			parseDns(Buffer.concat([header, Buffer.from([0x41, 0x61]), tail])),
		).toBeNull();
		expect(
			parseDns(Buffer.concat([header, Buffer.from([10, 0x61, 0x62])])),
		).toBeNull();
	});

	test("a record that runs past the end, a wrong address length and absurd counts are refused", () => {
		const good = dnsMessage({
			id: 1,
			qr: true,
			questions: [{ name: "a.org", type: "A" }],
			answers: [{ name: "a.org", type: "A", ttl: 1, data: "1.2.3.4" }],
		});
		expect(parseDns(good.subarray(0, good.length - 2))).toBeNull();
		const badLength = Buffer.from(good);
		badLength.writeUInt16BE(5, good.length - 6);
		expect(parseDns(badLength)).toBeNull();
		const many = Buffer.from(good);
		many.writeUInt16BE(65535, 6);
		expect(parseDns(many)).toBeNull();
		const manyQ = Buffer.from(good);
		manyQ.writeUInt16BE(500, 4);
		expect(parseDns(manyQ)).toBeNull();
		expect(parseDns(Buffer.alloc(11))).toBeNull();
		expect(parseDns(Buffer.alloc(0))).toBeNull();
	});

	test("an opcode other than QUERY is not read", () => {
		const m = Buffer.from(
			dnsMessage({
				id: 1,
				qr: false,
				questions: [{ name: "a.org", type: "A" }],
			}),
		);
		m[2] = 0x28; // opcode 5
		expect(parseDns(m)).toBeNull();
	});

	test("random bytes never throw", () => {
		let seed = 12345;
		const next = () => {
			seed = (seed * 1103515245 + 12345) & 0x7fffffff;
			return seed;
		};
		for (let i = 0; i < 2000; i++) {
			const b = Buffer.alloc(1 + (next() % 200));
			for (let j = 0; j < b.length; j++) b[j] = next() & 0xff;
			if (i % 2 === 0 && b.length >= 12) b.writeUInt16BE(next() % 3, 4);
			expect(() => parseDns(b)).not.toThrow();
		}
	});
});

describe("dnsOverTcp", () => {
	test("strips the two-byte length of a message that is whole in the segment", () => {
		const m = dnsMessage({
			id: 9,
			qr: false,
			questions: [{ name: "a.org", type: "A" }],
		});
		const framed = Buffer.concat([
			Buffer.from([m.length >> 8, m.length & 0xff]),
			m,
		]);
		expect(dnsOverTcp(framed)?.equals(m)).toBe(true);
	});
	test("a message that goes on in the next segment, a tiny length and an empty segment give null", () => {
		const m = dnsMessage({
			id: 9,
			qr: false,
			questions: [{ name: "a.org", type: "A" }],
		});
		const framed = Buffer.concat([
			Buffer.from([m.length >> 8, m.length & 0xff]),
			m,
		]);
		expect(dnsOverTcp(framed.subarray(0, framed.length - 3))).toBeNull();
		expect(dnsOverTcp(Buffer.from([0, 3, 1, 2, 3]))).toBeNull();
		expect(dnsOverTcp(Buffer.alloc(0))).toBeNull();
	});
});
