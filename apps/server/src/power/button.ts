/**
 * The NUC's power button as an input device (spec 4): which /dev/input/eventN it is, and what a press means.
 *
 * `findPowerButtons` is also what the server uses to tell Settings whether a button exists at all (any read error there
 * means "no button"); `watchButton` is the state machine of the `neo-power` service.
 *
 * Why presses and not holds: the kernel's ACPI button driver (drivers/acpi/button.c) reports key down and key up together
 * on each ACPI notify, so the time a button is held cannot be measured. One press = approve, two presses = shut down.
 */

/** KEY_POWER of linux/input-event-codes.h. */
export const KEY_POWER = 116;
const EV_KEY = 1;
/** After a first press, a second press within this many ms makes a double press; without one it was a single press. */
export const DOUBLE_WINDOW_MS = 2000;
/**
 * A press from ANOTHER device within this many ms of the previous press is the same physical press (a NUC lists the
 * button twice: PNP0C0C and LNXPWRBN). Presses of the same device are never merged. A real second press on the other
 * device that fast reads as one press; a person cannot press a button twice in 100 ms.
 */
export const SAME_PRESS_MS = 100;

/** struct input_event on x86-64: 16 bytes time, u16 type, u16 code, s32 value. */
const EVENT_SIZE = 24;

/**
 * Whether bit `bit` is set in the hex words of a `B: KEY=` line. The kernel prints the bitmap most significant word first,
 * one word per unsigned long: 64 bits on x86-64, the only architecture neo runs on.
 */
function hasKeyBit(bitmap: string, bit: number): boolean {
	const words = bitmap.trim().split(/\s+/);
	const word = words[words.length - 1 - Math.floor(bit / 64)];
	if (word === undefined || !/^[0-9a-fA-F]+$/.test(word)) return false;
	return ((BigInt(`0x${word}`) >> BigInt(bit % 64)) & 1n) === 1n;
}

/**
 * The /dev/input/eventN of every power button, from the text of /proc/bus/input/devices ([] when there is none). A block
 * counts when its name is "Power Button" and its KEY bitmap has KEY_POWER; "Video Bus", "Sleep Button" and keyboards do not
 * match. A NUC lists two such blocks (the ACPI fixed-feature button, Phys LNXPWRBN, and the button of the firmware's
 * control method, PNP0C0C) and which of them the physical button fires depends on the firmware, so all of them are kept
 * (the PNP0C0C one first) and the service reads every one as the same single button.
 */
export function findPowerButtons(procInputDevices: string): string[] {
	const firmware: string[] = [];
	const other: string[] = [];
	for (const block of procInputDevices.split(/\r?\n\s*\r?\n/)) {
		let name = "";
		let key = "";
		let phys = "";
		let sysfs = "";
		let event: string | null = null;
		for (const line of block.split(/\r?\n/)) {
			const text = line.trim();
			if (text.startsWith("N: Name=")) {
				name = text.slice("N: Name=".length).replace(/^"|"$/g, "");
			} else if (text.startsWith("P: Phys=")) {
				phys = text.slice("P: Phys=".length);
			} else if (text.startsWith("S: Sysfs=")) {
				sysfs = text.slice("S: Sysfs=".length);
			} else if (text.startsWith("B: KEY=")) {
				key = text.slice("B: KEY=".length);
			} else if (text.startsWith("H: Handlers=")) {
				event = /\bevent(\d+)\b/.exec(text)?.[1] ?? null;
			}
		}
		if (name !== "Power Button" || event === null) continue;
		if (!hasKeyBit(key, KEY_POWER)) continue;
		const path = `/dev/input/event${event}`;
		if (phys.includes("PNP0C0C") || sysfs.includes("PNP0C0C"))
			firmware.push(path);
		else other.push(path);
	}
	return [...firmware, ...other];
}

/**
 * Whether this host has a power button neo-power can read, for Settings (`devices.list`). `read` returns the text of
 * /proc/bus/input/devices; any read error (a Mac, a container without /proc/bus) means "no button".
 *
 * A virtual machine has none that counts, although an ACPI guest lists a "Power Button" (LNXPWRBN): that is how the hypervisor asks
 * the guest to shut down (`virsh shutdown`, `libvirt-guests`), so on a VM neo does not take the key over (install stage 61) and the
 * button approves nothing. `isVm` says whether this is a VM (`systemd-detect-virt --vm` succeeds).
 */
export function hasPowerButton(
	read: () => string,
	isVm: () => boolean = () => false,
): boolean {
	try {
		if (isVm()) return false;
		return findPowerButtons(read()).length > 0;
	} catch {
		return false;
	}
}

export interface WatchOptions {
	now(): number;
	/** Runs `fn` after `ms`; the returned function cancels it. */
	setTimer(ms: number, fn: () => void): () => void;
	/** One press and no second one within 2 s; called when the window ends. */
	onShort(): void;
	/** A second press within 2 s of the first; the approval is not run. */
	onDouble(): void;
}

/**
 * Reads input_event records from the chunks of one or several devices (a record may be split across two chunks of the same
 * device) and turns the power key into single and double presses. A press is a KEY_POWER event with value 1; releases and
 * key repeats are ignored (nothing is timed while the key is down). A press of another device within 100 ms of the previous
 * press is the same physical press. The first press opens a 2 s window: a second press inside it is a double press, and a
 * window that ends without one is a single press. A press after a double press starts over. Resolves when every stream
 * has ended and rejects when one fails; a window that is still open then is dropped.
 */
export async function watchButton(
	events: AsyncIterable<Buffer> | AsyncIterable<Buffer>[],
	opts: WatchOptions,
): Promise<void> {
	let last: { at: number; device: number } | null = null;
	let cancelWindow: (() => void) | null = null;

	const clearTimer = () => {
		cancelWindow?.();
		cancelWindow = null;
	};

	const press = (device: number) => {
		const at = opts.now();
		if (last && last.device !== device && at - last.at < SAME_PRESS_MS) return;
		last = { at, device };
		if (cancelWindow) {
			clearTimer();
			opts.onDouble();
			return;
		}
		cancelWindow = opts.setTimer(DOUBLE_WINDOW_MS, () => {
			cancelWindow = null;
			opts.onShort();
		});
	};

	// Each device has its own buffer: its records are cut at its own chunk borders.
	const read = async (
		stream: AsyncIterable<Buffer>,
		device: number,
	): Promise<void> => {
		let pending: Buffer = Buffer.alloc(0);
		for await (const chunk of stream) {
			pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
			while (pending.length >= EVENT_SIZE) {
				const type = pending.readUInt16LE(16);
				const code = pending.readUInt16LE(18);
				const value = pending.readInt32LE(20);
				pending = pending.subarray(EVENT_SIZE);
				if (type === EV_KEY && code === KEY_POWER && value === 1) press(device);
			}
		}
	};

	try {
		await Promise.all(
			(Array.isArray(events) ? events : [events]).map((stream, i) =>
				read(stream, i),
			),
		);
	} finally {
		clearTimer();
	}
}
