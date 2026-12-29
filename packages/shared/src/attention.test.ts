import { describe, expect, test } from "vitest";
import { AttentionItem } from "./attention.js";

const ok = {
	id: "pool-below-reserve",
	level: "error",
	title: "Machine storage is almost full",
	detail: "12 GB free",
	href: "/machines",
};

describe("AttentionItem", () => {
	test("accepts an item with and without a link", () => {
		expect(AttentionItem.safeParse(ok).success).toBe(true);
		expect(AttentionItem.safeParse({ ...ok, href: null }).success).toBe(true);
	});

	test("accepts the Network app's new-device filter and an encoded MAC", () => {
		for (const href of [
			"/network/devices?filter=new",
			"/network/devices/aa%3Abb%3Acc%3Add%3Aee%3Aff",
		])
			expect(AttentionItem.safeParse({ ...ok, href }).success).toBe(true);
		for (const href of ["/network?filter=old", "/x?filter=new&a=1"])
			expect(AttentionItem.safeParse({ ...ok, href }).success).toBe(false);
	});

	test("accepts the link that opens the popup of a waiting browser, on the start page only", () => {
		const parse = (href: string) =>
			AttentionItem.safeParse({ ...ok, href }).success;
		expect(parse("/?approve=6f1d1c52-0f0b-4c35-8f0e-4d7d2f6a0a02")).toBe(true);
		for (const href of [
			"/?approve=",
			"/?approve=a&x=1",
			"/settings?approve=a",
			"/?other=a",
			"//evil.test/?approve=a",
		])
			expect(parse(href), href).toBe(false);
	});

	test("accepts the two links into a part of a page: the API tokens and the Encryption card", () => {
		const parse = (href: string) =>
			AttentionItem.safeParse({ ...ok, href }).success;
		expect(parse("/settings/keys#api-tokens")).toBe(true);
		expect(parse("/settings/sign-in#encryption")).toBe(true);
		for (const href of [
			"/settings/keys#other",
			"/settings/keys#",
			"/settings/keys#encryption",
			"/settings/sign-in#",
			"/settings/sign-in#other",
			"/settings/sign-in#api-tokens",
			"/machines#api-tokens",
			"#api-tokens",
			"//evil.test/#api-tokens",
		])
			expect(parse(href), href).toBe(false);
	});

	test("accepts the Backups app's links: item pages, the state filters", () => {
		for (const href of [
			"/backups",
			"/backups/storage",
			"/backups/item/neo",
			"/backups/item/vm-6f1d1c52-0f0b-4c35-8f0e-4d7d2f6a0a02",
			"/backups?filter=never",
			"/backups?filter=failed",
			"/backups?filter=overdue",
			"/backups?filter=off",
		])
			expect(AttentionItem.safeParse({ ...ok, href }).success).toBe(true);
		for (const href of [
			"/backups?filter=protected",
			"/machines?filter=never",
			"/backups?filter=never&x=1",
			"/backups?filter=NEVER",
		])
			expect(AttentionItem.safeParse({ ...ok, href }).success).toBe(false);
	});

	test.each([
		["an unknown level", { level: "info" }],
		["an empty id", { id: "" }],
		["an empty title", { title: "" }],
		["an absolute url as link", { href: "https://evil.test/" }],
		["a protocol relative link", { href: "//evil.test/" }],
		["a javascript link", { href: "javascript:alert(1)" }],
		["a link with a query", { href: "/machines?x=1" }],
	])("refuses %s", (_what, over) => {
		expect(AttentionItem.safeParse({ ...ok, ...over }).success).toBe(false);
	});

	test("takes the box of a page that has the switch, and no other query there", () => {
		const parse = (href: string) =>
			AttentionItem.safeParse({ ...ok, href }).success;
		for (const page of [
			"/activity/system",
			"/disk",
			"/disk/space/%2F/%2Fsrv",
			"/settings/power",
			"/settings/logs",
		])
			expect(parse(`${page}?box=box-00000b02`), page).toBe(true);
		for (const href of [
			"/activity/system?box=local",
			"/activity/system?box=box-00000b02&x=1",
			"/activity/system?box=../x",
			"/disk?box=local",
			"/disks?box=box-00000b02",
			"/files?box=box-00000b02",
			"/settings/keys?box=box-00000b02",
			"/settings/power/x?box=box-00000b02",
			"/settings/power?box=local",
		])
			expect(parse(href), href).toBe(false);
	});
});
