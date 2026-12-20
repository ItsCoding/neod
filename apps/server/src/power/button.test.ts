import { describe, expect, test } from "vitest";
import {
	findPowerButtons,
	hasPowerButton,
	KEY_POWER,
	watchButton,
} from "./button.js";

// /proc/bus/input/devices as the kernel prints it (Documentation/input/input.rst, drivers/input/input.c): one block per device,
// blocks separated by an empty line. B: KEY= is a bitmap printed as hex words, the most significant first, one word per
// unsigned long (64 bits on x86-64): KEY_POWER (116) is bit 52 of the second word from the right, 0x10000000000000.
const NUC_TWO_BUTTONS = `I: Bus=0019 Vendor=0000 Product=0001 Version=0000
N: Name="Power Button"
P: Phys=PNP0C0C/button/input0
S: Sysfs=/devices/LNXSYSTM:00/LNXSYBUS:00/PNP0C0C:00/input/input0
U: Uniq=
H: Handlers=kbd event0
B: PROP=0
B: EV=3
B: KEY=10000000000000 0

I: Bus=0019 Vendor=0000 Product=0001 Version=0000
N: Name="Power Button"
P: Phys=LNXPWRBN/button/input0
S: Sysfs=/devices/LNXSYSTM:00/LNXPWRBN:00/input/input1
U: Uniq=
H: Handlers=kbd event1
B: PROP=0
B: EV=3
B: KEY=10000000000000 0

I: Bus=0003 Vendor=046d Product=c52b Version=0111
N: Name="Logitech USB Receiver"
P: Phys=usb-0000:00:14.0-2/input0
S: Sysfs=/devices/pci0000:00/0000:00:14.0/usb1/1-2/1-2:1.0/0003:046D:C52B.0001/input/input2
U: Uniq=
H: Handlers=sysrq kbd event2 leds
B: PROP=0
B: EV=120013
B: KEY=1000000000007 ff9f207ac14057ff febeffdfffefffff fffffffffffffffe
B: MSC=10
B: LED=1f
`;

// The same machine with the LNXPWRBN block first: the ACPI button of the firmware (PNP0C0C) still wins.
const NUC_LNXPWRBN_FIRST = `I: Bus=0019 Vendor=0000 Product=0001 Version=0000
N: Name="Power Button"
P: Phys=LNXPWRBN/button/input0
S: Sysfs=/devices/LNXSYSTM:00/LNXPWRBN:00/input/input0
U: Uniq=
H: Handlers=kbd event0
B: PROP=0
B: EV=3
B: KEY=10000000000000 0

I: Bus=0019 Vendor=0000 Product=0001 Version=0000
N: Name="Power Button"
P: Phys=PNP0C0C/button/input0
S: Sysfs=/devices/LNXSYSTM:00/LNXSYBUS:00/PNP0C0C:00/input/input1
U: Uniq=
H: Handlers=kbd event3
B: PROP=0
B: EV=3
B: KEY=10000000000000 0
`;

// Only the fixed-feature button: used as it is.
const ONLY_LNXPWRBN = `I: Bus=0019 Vendor=0000 Product=0001 Version=0000
N: Name="Power Button"
P: Phys=LNXPWRBN/button/input0
S: Sysfs=/devices/LNXSYSTM:00/LNXPWRBN:00/input/input0
U: Uniq=
H: Handlers=kbd event0
B: PROP=0
B: EV=3
B: KEY=10000000000000 0
`;

// A QEMU/KVM guest with ACPI (libvirt's default): it has a "Power Button" (LNXPWRBN, KEY_POWER) next to its keyboard and the
// "Sleep Button". That button is how `virsh shutdown` and `libvirt-guests` ask the guest to shut down (review I-2).
const QEMU_GUEST = `I: Bus=0011 Vendor=0001 Product=0001 Version=ab41
N: Name="AT Translated Set 2 keyboard"
P: Phys=isa0060/serio0/input0
S: Sysfs=/devices/platform/i8042/serio0/input/input0
U: Uniq=
H: Handlers=sysrq kbd event0 leds
B: PROP=0
B: EV=120013
B: KEY=402000000 3803078f800d001 feffffdfffefffff fffffffffffffffe
B: MSC=10
B: LED=7

I: Bus=0019 Vendor=0000 Product=0001 Version=0000
N: Name="Power Button"
P: Phys=LNXPWRBN/button/input0
S: Sysfs=/devices/LNXSYSTM:00/LNXPWRBN:00/input/input1
U: Uniq=
H: Handlers=kbd event1
B: PROP=0
B: EV=3
B: KEY=10000000000000 0

I: Bus=0019 Vendor=0000 Product=0003 Version=0000
N: Name="Sleep Button"
P: Phys=PNP0C0E/button/input0
S: Sysfs=/devices/LNXSYSTM:00/LNXSYBUS:00/PNP0C0E:00/input/input2
U: Uniq=
H: Handlers=kbd event2
B: PROP=0
B: EV=3
B: KEY=4000 0 0
`;

// A machine whose firmware shows no power button: a keyboard and the ACPI "Sleep Button" only.
const NO_BUTTON = `I: Bus=0011 Vendor=0001 Product=0001 Version=ab41
N: Name="AT Translated Set 2 keyboard"
P: Phys=isa0060/serio0/input0
S: Sysfs=/devices/platform/i8042/serio0/input/input0
U: Uniq=
H: Handlers=sysrq kbd event0 leds
B: PROP=0
B: EV=120013
B: KEY=402000000 3803078f800d001 feffffdfffefffff fffffffffffffffe
B: MSC=10
B: LED=7

I: Bus=0019 Vendor=0000 Product=0003 Version=0000
N: Name="Sleep Button"
P: Phys=PNP0C0E/button/input0
S: Sysfs=/devices/LNXSYSTM:00/LNXSYBUS:00/PNP0C0E:00/input/input2
U: Uniq=
H: Handlers=kbd event2
B: PROP=0
B: EV=3
B: KEY=4000 0 0
`;

// Named "Power Button" but without KEY_POWER (a made-up block): not the button.
const NAMED_BUT_NO_KEY = `I: Bus=0019 Vendor=0000 Product=0001 Version=0000
N: Name="Power Button"
P: Phys=LNXPWRBN/button/input0
S: Sysfs=/devices/LNXSYSTM:00/LNXPWRBN:00/input/input0
U: Uniq=
H: Handlers=kbd event0
B: PROP=0
B: EV=3
B: KEY=4000 0 0
`;

// A small computer with two "Power Button" blocks, both with KEY_POWER (bit 116) and
// KEY_WAKEUP (bit 143: the 8000 word), and a "Video Bus" that must not match (its bitmap has no bit 116).
const SMALL_PC = `I: Bus=0019 Vendor=0000 Product=0003 Version=0000
N: Name="Sleep Button"
P: Phys=PNP0C0E/button/input0
S: Sysfs=/devices/LNXSYSTM:00/LNXSYBUS:01/PNP0C0E:00/input/input0
U: Uniq=
H: Handlers=kbd event0
B: PROP=0
B: EV=3
B: KEY=4000 0 0

I: Bus=0019 Vendor=0000 Product=0001 Version=0000
N: Name="Power Button"
P: Phys=PNP0C0C/button/input0
S: Sysfs=/devices/LNXSYSTM:00/LNXSYBUS:00/PNP0C0C:00/input/input2
U: Uniq=
H: Handlers=kbd event1
B: PROP=0
B: EV=3
B: KEY=8000 10000000000000 0

I: Bus=0019 Vendor=0000 Product=0001 Version=0000
N: Name="Power Button"
P: Phys=LNXPWRBN/button/input0
S: Sysfs=/devices/LNXSYSTM:00/LNXPWRBN:00/input/input3
U: Uniq=
H: Handlers=kbd event2
B: PROP=0
B: EV=3
B: KEY=8000 10000000000000 0

I: Bus=0019 Vendor=0000 Product=0006 Version=0000
N: Name="Video Bus"
P: Phys=LNXVIDEO/video/input0
S: Sysfs=/devices/LNXSYSTM:00/LNXSYBUS:00/PNP0A08:00/LNXVIDEO:00/input/input4
U: Uniq=
H: Handlers=kbd event3
B: PROP=0
B: EV=3
B: KEY=3e000b00000000 0 0 0
`;

describe("findPowerButtons", () => {
	test("both Power Button blocks, the Video Bus and the Sleep Button not", () => {
		expect(findPowerButtons(SMALL_PC)).toEqual([
			"/dev/input/event1",
			"/dev/input/event2",
		]);
	});

	test("two blocks of an Intel sample: both, the PNP0C0C one first", () => {
		expect(findPowerButtons(NUC_TWO_BUTTONS)).toEqual([
			"/dev/input/event0",
			"/dev/input/event1",
		]);
		expect(findPowerButtons(NUC_LNXPWRBN_FIRST)).toEqual([
			"/dev/input/event3",
			"/dev/input/event0",
		]);
	});

	test("a QEMU guest lists its ACPI power button, so a VM is told apart by systemd-detect-virt, not by the device list", () => {
		expect(findPowerButtons(QEMU_GUEST)).toEqual(["/dev/input/event1"]);
		expect(hasPowerButton(() => QEMU_GUEST)).toBe(true);
		expect(
			hasPowerButton(
				() => QEMU_GUEST,
				() => true,
			),
		).toBe(false);
		// a real small PC is not a VM
		expect(
			hasPowerButton(
				() => SMALL_PC,
				() => false,
			),
		).toBe(true);
	});

	test("hasPowerButton: true for a real small PC, false without a button, false when the file cannot be read", () => {
		expect(hasPowerButton(() => SMALL_PC)).toBe(true);
		expect(hasPowerButton(() => NO_BUTTON)).toBe(false);
		expect(hasPowerButton(() => "")).toBe(false);
		expect(
			hasPowerButton(() => {
				throw new Error("ENOENT");
			}),
		).toBe(false);
	});

	test("one block (LNXPWRBN only): that one", () => {
		expect(findPowerButtons(ONLY_LNXPWRBN)).toEqual(["/dev/input/event0"]);
	});

	test("no Power Button, or one without KEY_POWER: empty", () => {
		expect(findPowerButtons(NO_BUTTON)).toEqual([]);
		expect(findPowerButtons(NAMED_BUT_NO_KEY)).toEqual([]);
		expect(findPowerButtons("")).toEqual([]);
	});

	test("a keyboard that has bit 116 but another name is not the button", () => {
		const block = NUC_TWO_BUTTONS.split("\n\n")[2] ?? "";
		const withBit = block.replace(/B: KEY=.*/, "B: KEY=10000000000000 0");
		expect(findPowerButtons(withBit)).toEqual([]);
	});

	test("CRLF and a missing final newline do not matter", () => {
		expect(
			findPowerButtons(ONLY_LNXPWRBN.trimEnd().replaceAll("\n", "\r\n")),
		).toEqual(["/dev/input/event0"]);
	});
});

/** One 24-byte struct input_event of x86-64 (16 bytes time, u16 type, u16 code, s32 value), little endian. */
function record(type: number, code: number, value: number): Buffer {
	const b = Buffer.alloc(24);
	b.writeUInt16LE(type, 16);
	b.writeUInt16LE(code, 18);
	b.writeInt32LE(value, 20);
	return b;
}
const press = (): Buffer => record(1, KEY_POWER, 1);
const release = (): Buffer => record(1, KEY_POWER, 0);
const repeat = (): Buffer => record(1, KEY_POWER, 2);
const sync = (): Buffer => record(0, 0, 0);

/**
 * A clock and a timer list the test moves by hand; the devices' streams are fed by `push` (device 0) or `pushOn` and end
 * with `end`.
 */
function harness(devices = 1) {
	let clock = 10_000;
	const timers: { at: number; fn: () => void; live: boolean }[] = [];
	const calls = { short: 0, double: 0 };
	const queues: Buffer[][] = Array.from({ length: devices }, () => []);
	const wakes: ((() => void) | null)[] = Array.from(
		{ length: devices },
		() => null,
	);
	let ended = false;
	const events: AsyncIterable<Buffer>[] = queues.map((queue, i) => ({
		async *[Symbol.asyncIterator]() {
			for (;;) {
				const next = queue.shift();
				if (next) yield next;
				else if (ended) return;
				else await new Promise<void>((r) => (wakes[i] = r));
			}
		},
	}));
	const poke = () => {
		for (let i = 0; i < wakes.length; i++) {
			const w = wakes[i];
			wakes[i] = null;
			w?.();
		}
	};
	const done = watchButton(events, {
		now: () => clock,
		setTimer: (ms, fn) => {
			const t = { at: clock + ms, fn, live: true };
			timers.push(t);
			return () => {
				t.live = false;
			};
		},
		onShort: () => {
			calls.short++;
		},
		onDouble: () => {
			calls.double++;
		},
	});
	const settle = () => new Promise<void>((r) => setImmediate(r));
	return {
		calls,
		/** Hand the stream a chunk and let the watcher read it. */
		async push(...chunks: Buffer[]) {
			await this.pushOn(0, ...chunks);
		},
		async pushOn(device: number, ...chunks: Buffer[]) {
			queues[device]?.push(...chunks);
			poke();
			await settle();
		},
		/** Move the clock; timers that are due and not cancelled fire. */
		async advance(ms: number) {
			clock += ms;
			for (const t of timers) {
				if (t.live && t.at <= clock) {
					t.live = false;
					t.fn();
				}
			}
			await settle();
		},
		async end() {
			ended = true;
			poke();
			await done;
		},
		liveTimers: () => timers.filter((t) => t.live).length,
	};
}

describe("watchButton", () => {
	test("a single press: onShort once, when the 2000 ms window ends and not before", async () => {
		const h = harness();
		await h.push(press(), sync());
		await h.advance(1999);
		expect(h.calls).toEqual({ short: 0, double: 0 });
		await h.advance(1);
		expect(h.calls).toEqual({ short: 1, double: 0 });
		await h.advance(10_000);
		expect(h.calls).toEqual({ short: 1, double: 0 });
		await h.end();
	});

	test("two presses 300 ms apart on the same device: onDouble once, onShort never", async () => {
		const h = harness();
		await h.push(press());
		await h.advance(300);
		await h.push(press());
		expect(h.calls).toEqual({ short: 0, double: 1 });
		expect(h.liveTimers()).toBe(0);
		await h.advance(10_000);
		expect(h.calls).toEqual({ short: 0, double: 1 });
		await h.end();
	});

	test("presses of the same device are never merged, however close", async () => {
		const h = harness(2);
		await h.pushOn(0, press());
		await h.advance(40);
		await h.pushOn(0, press());
		expect(h.calls).toEqual({ short: 0, double: 1 });
		await h.end();
	});

	test("the same press reported by event1 and event2 40 ms apart is ONE press", async () => {
		const h = harness(2);
		await h.pushOn(0, press());
		await h.advance(40);
		await h.pushOn(1, press());
		expect(h.calls).toEqual({ short: 0, double: 0 });
		await h.advance(1959);
		expect(h.calls.short).toBe(0);
		await h.advance(1);
		expect(h.calls).toEqual({ short: 1, double: 0 });
		await h.end();
	});

	test("two presses on different devices 150 ms apart are two presses: a double", async () => {
		const h = harness(2);
		await h.pushOn(0, press());
		await h.advance(150);
		await h.pushOn(1, press());
		expect(h.calls).toEqual({ short: 0, double: 1 });
		await h.end();
	});

	test("edge: a real second press on the other device within 100 ms reads as one press", async () => {
		const h = harness(2);
		await h.pushOn(0, press());
		await h.advance(99);
		await h.pushOn(1, press());
		await h.advance(2000);
		expect(h.calls).toEqual({ short: 1, double: 0 });
		await h.end();
	});

	test("the duplicate is measured against the previous press, also after a double", async () => {
		const h = harness(2);
		await h.pushOn(0, press());
		await h.advance(300);
		await h.pushOn(0, press());
		expect(h.calls.double).toBe(1);
		// the other device reports the second press 30 ms later: not a third press, no new window
		await h.advance(30);
		await h.pushOn(1, press());
		expect(h.liveTimers()).toBe(0);
		await h.advance(5000);
		expect(h.calls).toEqual({ short: 0, double: 1 });
		await h.end();
	});

	test("presses 2100 ms apart are two single presses", async () => {
		const h = harness();
		await h.push(press());
		await h.advance(2100);
		await h.push(press());
		await h.advance(2000);
		expect(h.calls).toEqual({ short: 2, double: 0 });
		await h.end();
	});

	test("a third press after a double starts a new window", async () => {
		const h = harness();
		await h.push(press());
		await h.advance(300);
		await h.push(press());
		await h.advance(300);
		await h.push(press());
		expect(h.calls).toEqual({ short: 0, double: 1 });
		await h.advance(2000);
		expect(h.calls).toEqual({ short: 1, double: 1 });
		await h.end();
	});

	test("releases (value 0), repeats (value 2), other keys and other event types have no effect", async () => {
		const h = harness();
		await h.push(release(), repeat(), sync());
		await h.push(record(1, 30, 1), record(1, 30, 0), record(4, 4, 116));
		await h.advance(5000);
		expect(h.calls).toEqual({ short: 0, double: 0 });
		expect(h.liveTimers()).toBe(0);
		// a press followed by its release and repeats: still one press, no hold timing
		await h.push(press(), release(), repeat(), repeat());
		await h.advance(5000);
		expect(h.calls).toEqual({ short: 1, double: 0 });
		await h.end();
	});

	test("a record split across chunks, and several records in one chunk", async () => {
		const h = harness();
		const p = press();
		await h.push(p.subarray(0, 10));
		await h.push(p.subarray(10, 23));
		expect(h.liveTimers()).toBe(0);
		await h.push(p.subarray(23), Buffer.concat([sync(), release()]));
		expect(h.liveTimers()).toBe(1);
		await h.advance(2000);
		expect(h.calls).toEqual({ short: 1, double: 0 });
		await h.end();
	});

	test("two devices: a record split across chunks is put together per device", async () => {
		const h = harness(2);
		const a = press();
		const b = press();
		await h.pushOn(0, a.subarray(0, 12));
		await h.pushOn(1, b.subarray(0, 20));
		await h.pushOn(0, a.subarray(12));
		await h.pushOn(1, b.subarray(20));
		// both halves made one press each: the second came 0 ms after the first on another device, so it is the same press
		await h.advance(2000);
		expect(h.calls).toEqual({ short: 1, double: 0 });
		await h.end();
	});

	test("the stream ending with a window open drops it: no late onShort", async () => {
		const h = harness();
		await h.push(press());
		await h.end();
		expect(h.liveTimers()).toBe(0);
		expect(h.calls).toEqual({ short: 0, double: 0 });
	});
});
