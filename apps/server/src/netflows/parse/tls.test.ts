import { clientHello } from "@neo/host";
import { describe, expect, test } from "vitest";
import { parsePacket } from "./packet.js";
import { fixtureRecords } from "./test-support.js";
import { parseClientHelloSni } from "./tls.js";

describe("parseClientHelloSni", () => {
	test("the two recorded ClientHellos (1.5 KB each, one segment) give their names", () => {
		const names = fixtureRecords("any-dns-tls.pcap")
			.map(parsePacket)
			.filter((p) => p?.proto === 6)
			.map((p) => (p ? parseClientHelloSni(p.payload) : null));
		expect(names).toEqual(["example.org", "www.github.com"]);
	});

	test("a built ClientHello gives its name, lower case", () => {
		expect(parseClientHelloSni(clientHello("Api.Example.ORG"))).toBe(
			"api.example.org",
		);
		expect(parseClientHelloSni(clientHello("example.org", 1200))).toBe(
			"example.org",
		);
	});

	test("a ClientHello without a server name has no name", () => {
		expect(parseClientHelloSni(clientHello())).toBeNull();
	});

	test("something that is not a ClientHello has no name", () => {
		expect(
			parseClientHelloSni(Buffer.from("GET / HTTP/1.1\r\n\r\n")),
		).toBeNull();
		const serverHello = Buffer.from(clientHello("example.org"));
		serverHello[5] = 0x02;
		expect(parseClientHelloSni(serverHello)).toBeNull();
		expect(parseClientHelloSni(Buffer.alloc(0))).toBeNull();
	});

	test("a ClientHello split across segments is truncated, never an error", () => {
		const whole = clientHello("example.org", 1200);
		// the name is early, so a first segment that has it still gives it
		expect(parseClientHelloSni(whole.subarray(0, 300))).toBe("example.org");
		// a first segment that ends before the name does not
		for (const n of [0, 3, 5, 8, 9, 20, 43, 44, 60]) {
			const got = parseClientHelloSni(whole.subarray(0, n));
			expect(got === null || got === "truncated", `${n}: ${got}`).toBe(true);
		}
		expect(parseClientHelloSni(whole.subarray(0, 60))).toBe("truncated");
	});

	test("a record length past the captured length, and an extensions length past it, are truncated", () => {
		const b = Buffer.from(clientHello(undefined, 0));
		b.writeUInt16BE(0xffff, 3); // record length
		// the whole hello is captured, there is no server name, but the extensions block ends inside what we have
		expect(parseClientHelloSni(b)).toBeNull();
		const cut = Buffer.from(clientHello("example.org", 800)).subarray(0, 70);
		cut.writeUInt16BE(5000, 3);
		expect(parseClientHelloSni(cut)).toBe("truncated");
	});

	test("a server name that is not a hostname gives null", () => {
		const hello = (name: string) => {
			const b = Buffer.from(clientHello("x".repeat(name.length)));
			Buffer.from(name, "latin1").copy(b, b.indexOf("xxx"));
			return b;
		};
		expect(parseClientHelloSni(hello("exa mple.org"))).toBeNull();
		expect(parseClientHelloSni(hello("exa\u0001mple.org"))).toBeNull();
		expect(parseClientHelloSni(hello("-bad.example"))).toBeNull();
		expect(parseClientHelloSni(hello("a..example"))).toBeNull();
		expect(parseClientHelloSni(hello("ok_name.example"))).toBe(
			"ok_name.example",
		);
	});

	test("an over-long server name gives null", () => {
		expect(
			parseClientHelloSni(clientHello(`${"a".repeat(63)}.`.repeat(5))),
		).toBeNull();
	});

	test("lengths that lie never throw", () => {
		const base = clientHello("example.org", 100);
		for (let i = 0; i < base.length; i++) {
			for (const v of [0, 0xff]) {
				const b = Buffer.from(base);
				b[i] = v;
				expect(() => parseClientHelloSni(b)).not.toThrow();
			}
		}
	});
});
