import { describe, expect, test } from "vitest";
import {
	MAX_WEB_ADDRESSES,
	WebAddress,
	WebAddressRemoveInput,
	WebAddressSetInput,
	WebAddressVerifyInput,
} from "./web-address.js";

const OP = "11111111-1111-4111-8111-111111111111";
const SET = {
	name: "dev-vm",
	label: "dev",
	port: 3000,
	scheme: "http",
	tlsInsecure: false,
	opId: OP,
};

describe("web addresses of a machine", () => {
	test("a machine may have at most 10 web addresses", () => {
		expect(MAX_WEB_ADDRESSES).toBe(10);
	});

	test("a web address carries the slot of its route", () => {
		const entry = {
			slot: "a1b2c3d4e5f6",
			label: "dev",
			port: 3000,
			scheme: "http",
			tlsInsecure: false,
			auth: "none",
			ip: "192.168.122.50",
			url: "https://dev.lab.example.test",
			ipMismatch: null,
		};
		expect(WebAddress.safeParse(entry).success).toBe(true);
		const { slot: _slot, ...without } = entry;
		expect(WebAddress.safeParse(without).success).toBe(false);
		expect(WebAddress.safeParse({ ...entry, slot: "" }).success).toBe(false);
	});

	test("set: no slot creates a new address, a slot changes that one, a bad slot is refused", () => {
		expect(WebAddressSetInput.safeParse(SET).success).toBe(true);
		expect(
			WebAddressSetInput.safeParse({ ...SET, slot: "a1b2c3d4e5f6" }).success,
		).toBe(true);
		for (const slot of ["", "A1", "a-b", "a".repeat(17)])
			expect(WebAddressSetInput.safeParse({ ...SET, slot }).success, slot).toBe(
				false,
			);
	});

	test("remove and verify name the address by its slot", () => {
		expect(
			WebAddressRemoveInput.safeParse({ name: "dev-vm", opId: OP }).success,
		).toBe(false);
		expect(
			WebAddressRemoveInput.safeParse({
				name: "dev-vm",
				slot: "a1b2c3d4e5f6",
				opId: OP,
			}).success,
		).toBe(true);
		expect(WebAddressVerifyInput.safeParse({ name: "dev-vm" }).success).toBe(
			false,
		);
		expect(
			WebAddressVerifyInput.safeParse({ name: "dev-vm", slot: "a1b2c3d4e5f6" })
				.success,
		).toBe(true);
	});
});
