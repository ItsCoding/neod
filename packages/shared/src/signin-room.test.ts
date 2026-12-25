import { describe, expect, test } from "vitest";
import { networkOf, roomFor } from "./signin-room.js";

describe("the network of a sender", () => {
	test("is the /24 of an IPv4 address and the /48 of an IPv6 one", () => {
		expect(networkOf("203.0.113.7")).toBe(networkOf("203.0.113.250"));
		expect(networkOf("203.0.113.7")).not.toBe(networkOf("203.0.114.7"));
		expect(networkOf("::ffff:203.0.113.7")).toBe(networkOf("203.0.113.9"));
		expect(networkOf("2001:db8:1:2::5")).toBe(
			networkOf("2001:DB8:0001:ffff::"),
		);
		expect(networkOf("2001:db8::1")).toBe(networkOf("2001:db8:0:7::2"));
		expect(networkOf("2001:db8:1::1")).not.toBe(networkOf("2001:db8:2::1"));
		expect(networkOf(undefined)).toBe(networkOf("not an address"));
	});
});

describe("room for one more", () => {
	const limits = { max: 6, perNetwork: 4, quiet: 2 };
	const held = (...networks: string[]) =>
		networks.map((network, i) => [`k${i}`, network] as const);

	test("while there is room, up to what one network may hold", () => {
		expect(roomFor(held("a", "a", "a"), "a", limits)).toBe("yes");
		expect(roomFor(held("a", "a", "a", "a"), "a", limits)).toBe("no");
		expect(roomFor(held("a", "a", "a", "a"), "b", limits)).toBe("yes");
	});

	test("full: the busiest network gives its oldest to a quieter one, and takes no more", () => {
		const full = held("b", "a", "a", "a", "a", "c");
		expect(roomFor(full, "a", limits)).toBe("no");
		expect(roomFor(full, "d", limits)).toEqual({ drop: "k1" });
		expect(roomFor(full, "b", limits)).toEqual({ drop: "k1" });
	});

	test("full of networks that hold little, the newcomer is refused", () => {
		expect(roomFor(held("a", "a", "b", "b", "c", "c"), "d", limits)).toBe("no");
	});
});
