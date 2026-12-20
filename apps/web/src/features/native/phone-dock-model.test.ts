import type { AppRef } from "@neo/shared";
import { describe, expect, it } from "vitest";
import {
	defaultPhoneSlots,
	PHONE_DOCK_DEFAULT_PINS,
	PHONE_DOCK_MAX_SLOTS,
	PHONE_DOCK_MIN_SLOTS,
	PHONE_DOCK_SEED,
	phoneDockSlots,
	resolveSlots,
	togglePin,
} from "./phone-dock-model";

const ref = (id: string) => `builtin:${id}` as AppRef;
const ALL: AppRef[] = [
	"assistant",
	"home",
	"machines",
	"docker",
	"terminal",
	"files",
	"notes",
	"settings",
	"activity",
].map(ref);

const slots = (input: Partial<Parameters<typeof phoneDockSlots>[0]> = {}) =>
	phoneDockSlots({
		slots: 4,
		pins: PHONE_DOCK_DEFAULT_PINS,
		recents: [],
		available: ALL,
		...input,
	});
const names = (list: ReturnType<typeof slots>) =>
	list.map((s) => s.ref.replace("builtin:", ""));

describe("slot counts", () => {
	it("the limits are 3 and 10", () => {
		expect(PHONE_DOCK_MIN_SLOTS).toBe(3);
		expect(PHONE_DOCK_MAX_SLOTS).toBe(10);
	});

	it("auto: 4 on every portrait phone, more on wider screens, at most 10", () => {
		expect(defaultPhoneSlots(390)).toBe(4);
		expect(defaultPhoneSlots(430)).toBe(4);
		expect(defaultPhoneSlots(600)).toBe(5);
		expect(defaultPhoneSlots(1200)).toBe(10);
		expect(defaultPhoneSlots(5000)).toBe(10);
		expect(defaultPhoneSlots(100)).toBe(4);
	});

	it("a number is taken as it is, auto follows the width", () => {
		expect(resolveSlots(7, 390)).toBe(7);
		expect(resolveSlots("auto", 600)).toBe(5);
	});
});

describe("phoneDockSlots", () => {
	it("by default: Assistant pinned, then Machines, Docker, Terminal", () => {
		const list = slots();
		expect(names(list)).toEqual([
			"assistant",
			"machines",
			"docker",
			"terminal",
		]);
		expect(list.map((s) => s.pinned)).toEqual([true, false, false, false]);
	});

	it("without the Assistant the seed's fourth app, the Overview, fills in", () => {
		const list = slots({
			available: ALL.filter((r) => r !== "builtin:assistant"),
			pins: [],
		});
		expect(names(list)).toEqual(["machines", "docker", "terminal", "home"]);
	});

	it("the seed is Machines, Docker, Terminal, Overview", () => {
		expect(PHONE_DOCK_SEED).toEqual([
			"builtin:machines",
			"builtin:docker",
			"builtin:terminal",
			"builtin:home",
		]);
	});

	it("pins come first, in pin order", () => {
		const list = slots({ pins: [ref("notes"), ref("files")], slots: 5 });
		expect(names(list).slice(0, 2)).toEqual(["notes", "files"]);
		expect(list.slice(0, 2).every((s) => s.pinned)).toBe(true);
	});

	it("recents fill the rest, most recent first, without duplicates", () => {
		const list = slots({
			slots: 5,
			pins: [ref("assistant")],
			recents: [ref("notes"), ref("assistant"), ref("files"), ref("notes")],
		});
		expect(names(list)).toEqual([
			"assistant",
			"notes",
			"files",
			"machines",
			"docker",
		]);
	});

	it("an unavailable app is skipped, pinned or recent", () => {
		const list = slots({
			pins: [ref("assistant")],
			recents: [ref("vaults")],
			available: ALL.filter((r) => r !== "builtin:assistant"),
		});
		expect(names(list)).toEqual(["machines", "docker", "terminal", "home"]);
	});

	it("with 6 slots and 2 pins, 4 slots are recents or seed", () => {
		const list = slots({
			slots: 6,
			pins: [ref("assistant"), ref("notes")],
			recents: [ref("settings")],
		});
		expect(names(list)).toEqual([
			"assistant",
			"notes",
			"settings",
			"machines",
			"docker",
			"terminal",
		]);
		expect(list.filter((s) => s.pinned).length).toBe(2);
	});

	it("more stored pins than slots - 1: only the first slots - 1 show", () => {
		const pins = [
			ref("assistant"),
			ref("home"),
			ref("machines"),
			ref("docker"),
		];
		const list = slots({ slots: 3, pins });
		expect(names(list)).toEqual(["assistant", "home", "terminal"]);
		expect(list.filter((s) => s.pinned).length).toBe(2);
	});

	it("web apps can be pinned and shown", () => {
		const web = "svc:abcdefabcdef" as AppRef;
		const list = slots({ pins: [web], available: [...ALL, web] });
		expect(list[0]).toEqual({ ref: web, pinned: true });
	});

	it("never more slots than apps exist", () => {
		const list = slots({
			slots: 10,
			pins: [],
			available: [ref("home"), ref("machines")],
		});
		expect(names(list)).toEqual(["machines", "home"]);
	});

	it("when recents and the seed run out, the other apps fill the slots in their order", () => {
		const list = slots({
			slots: 8,
			pins: [ref("assistant")],
			recents: [ref("notes")],
		});
		expect(names(list)).toEqual([
			"assistant",
			"notes",
			"machines",
			"docker",
			"terminal",
			"home",
			"files",
			"settings",
		]);
		expect(list.filter((s) => s.pinned).length).toBe(1);
	});

	it("the fillers never repeat a stored pin that is out of sight", () => {
		const list = slots({
			slots: 3,
			pins: [ref("assistant"), ref("files"), ref("notes"), ref("settings")],
		});
		expect(names(list)).toEqual(["assistant", "files", "machines"]);
	});
});

describe("togglePin", () => {
	it("pins an app", () => {
		expect(togglePin([], ref("docker"), 4)).toEqual({
			pins: [ref("docker")],
			refused: null,
		});
	});

	it("unpins an app that is pinned", () => {
		expect(togglePin([ref("docker"), ref("home")], ref("docker"), 4)).toEqual({
			pins: [ref("home")],
			refused: null,
		});
	});

	it("with 4 slots the 4th pin is refused", () => {
		const three = [ref("a"), ref("b"), ref("c")];
		expect(togglePin(three, ref("d"), 4)).toEqual({
			pins: three,
			refused: "limit",
		});
		expect(togglePin(two(), ref("c"), 4).refused).toBeNull();
	});

	it("with 6 slots the 5th pin is accepted and the 6th refused", () => {
		const four = ["a", "b", "c", "d"].map(ref);
		const five = togglePin(four, ref("e"), 6);
		expect(five.refused).toBeNull();
		expect(five.pins).toHaveLength(5);
		expect(togglePin(five.pins, ref("f"), 6)).toEqual({
			pins: five.pins,
			refused: "limit",
		});
	});

	it("unpinning works at the limit", () => {
		const three = [ref("a"), ref("b"), ref("c")];
		expect(togglePin(three, ref("b"), 4).pins).toEqual([ref("a"), ref("c")]);
	});

	it("does not change the list it is given", () => {
		const pins = [ref("a")];
		togglePin(pins, ref("b"), 4);
		expect(pins).toEqual([ref("a")]);
	});
});

function two(): AppRef[] {
	return [ref("a"), ref("b")];
}
