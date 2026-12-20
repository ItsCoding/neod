import { describe, expect, test } from "vitest";
import { limitKeyOf } from "./internal-protocol.js";

describe("limitKeyOf", () => {
	test("an IPv4 address is its own key", () => {
		expect(limitKeyOf("203.0.113.7")).toBe("203.0.113.7");
		expect(limitKeyOf("0.0.0.0")).toBe("0.0.0.0");
	});

	test("every address of an IPv6 /64 has the same key, written in any form", () => {
		const key = "2001:db8:1:2::/64";
		for (const ip of [
			"2001:db8:1:2::1",
			"2001:0db8:0001:0002:aaaa:bbbb:cccc:dddd",
			"2001:DB8:1:2:0:0:0:ffff",
			"2001:db8:1:2:1:2:3:4%eth0",
			"2001:db8:1:2::",
		]) {
			expect(limitKeyOf(ip), ip).toBe(key);
		}
	});

	test("another /64 has another key, and compressed forms are read right", () => {
		expect(limitKeyOf("2001:db8:1:3::1")).toBe("2001:db8:1:3::/64");
		expect(limitKeyOf("2001:db8::1")).toBe("2001:db8:0:0::/64");
		expect(limitKeyOf("::1")).toBe("0:0:0:0::/64");
		expect(limitKeyOf("::")).toBe("0:0:0:0::/64");
		expect(limitKeyOf("fe80::1:2:3:4")).toBe("fe80:0:0:0::/64");
	});

	test("an IPv4-mapped address and anything that is not an address are left alone", () => {
		expect(limitKeyOf("::ffff:203.0.113.7")).toBe("::ffff:203.0.113.7");
		expect(limitKeyOf("nonsense")).toBe("nonsense");
		expect(limitKeyOf("zz:zz:zz:zz:zz:zz:zz:zz")).toBe(
			"zz:zz:zz:zz:zz:zz:zz:zz",
		);
	});
});
