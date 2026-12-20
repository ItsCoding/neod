import { execFileSync } from "node:child_process";
import {
	closeSync,
	constants,
	existsSync,
	mkdtempSync,
	openSync,
	rmSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, test } from "vitest";
import { DOUBLE_WINDOW_MS, KEY_POWER } from "./button.js";
import { type DeviceReader, openDevice, startPower } from "./service.js";

// The unit runs /usr/bin/cat (Debian); a Mac has it at /bin/cat.
const CAT = existsSync("/usr/bin/cat") ? "/usr/bin/cat" : "/bin/cat";

/** One struct input_event: 16 bytes time, u16 type (EV_KEY), u16 code, s32 value (1 = down). */
function press(): Buffer {
	const record = Buffer.alloc(24);
	record.writeUInt16LE(1, 16);
	record.writeUInt16LE(KEY_POWER, 18);
	record.writeInt32LE(1, 20);
	return record;
}

/** A fake clock and a fake window timer, so that "2 s later" needs no waiting. */
function fakeClock() {
	let at = 0;
	const timers = new Map<number, () => void>();
	let next = 0;
	return {
		now: () => at,
		setTimer: (_ms: number, fn: () => void) => {
			const id = next++;
			timers.set(id, fn);
			return () => timers.delete(id);
		},
		/** Fires every timer that is still set, as if the 2 s were over. */
		elapse: () => {
			at += DOUBLE_WINDOW_MS + 1;
			for (const [id, fn] of [...timers]) {
				timers.delete(id);
				fn();
			}
		},
		pending: () => timers.size,
	};
}

/** A device that is a stream the test writes to; close() ends it, as a signalled reader process would. */
function fakeDevice() {
	const stream = new PassThrough();
	const closed = { count: 0 };
	const reader: DeviceReader = {
		events: stream,
		close: () => {
			closed.count++;
			stream.end();
		},
	};
	return { stream, reader, closed };
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("startPower: stopping the service", () => {
	test("stop closes every device and finished resolves", async () => {
		const a = fakeDevice();
		const b = fakeDevice();
		const clock = fakeClock();
		const power = startPower({
			paths: ["/dev/input/event1", "/dev/input/event2"],
			open: (path) => (path.endsWith("1") ? a.reader : b.reader),
			...clock,
			onShort: () => {},
			onDouble: () => {},
		});
		power.stop();
		await expect(power.finished).resolves.toBeUndefined();
		expect(a.closed.count).toBe(1);
		expect(b.closed.count).toBe(1);
	});

	test("a single press that is waiting for its window does not approve when the service stops", async () => {
		const dev = fakeDevice();
		const clock = fakeClock();
		let approved = 0;
		const power = startPower({
			paths: ["/dev/input/event1"],
			open: () => dev.reader,
			...clock,
			onShort: () => approved++,
			onDouble: () => {},
		});
		dev.stream.write(press());
		await settle();
		expect(clock.pending()).toBe(1);
		power.stop();
		await power.finished;
		// the window was dropped with the stop, and one that fires anyway (a race) runs nothing
		expect(clock.pending()).toBe(0);
		clock.elapse();
		expect(approved).toBe(0);
	});

	test("a window timer that fires after stop() but before the stream has ended runs nothing", async () => {
		const dev = fakeDevice();
		// a reader that takes a moment to end after close(), as a process does after SIGTERM
		const slow: DeviceReader = {
			events: dev.stream,
			close: () => setTimeout(() => dev.stream.end(), 20),
		};
		const clock = fakeClock();
		let approved = 0;
		const power = startPower({
			paths: ["/dev/input/event1"],
			open: () => slow,
			...clock,
			onShort: () => approved++,
			onDouble: () => {},
		});
		dev.stream.write(press());
		await settle();
		power.stop();
		clock.elapse();
		await power.finished;
		expect(approved).toBe(0);
	});

	test("a double press that arrives while stopping does not power off", async () => {
		const dev = fakeDevice();
		const slow: DeviceReader = {
			events: dev.stream,
			close: () => setTimeout(() => dev.stream.end(), 20),
		};
		const clock = fakeClock();
		let off = 0;
		const power = startPower({
			paths: ["/dev/input/event1"],
			open: () => slow,
			...clock,
			onShort: () => {},
			onDouble: () => off++,
		});
		dev.stream.write(press());
		await settle();
		power.stop();
		dev.stream.write(press());
		await power.finished;
		expect(off).toBe(0);
	});

	test("a device that ends on its own is a failure, and so is a stream error", async () => {
		const dev = fakeDevice();
		const clock = fakeClock();
		const power = startPower({
			paths: ["/dev/input/event1"],
			open: () => dev.reader,
			...clock,
			onShort: () => {},
			onDouble: () => {},
		});
		dev.stream.end();
		await expect(power.finished).rejects.toThrow("the input device ended");

		const bad = fakeDevice();
		const power2 = startPower({
			paths: ["/dev/input/event1"],
			open: () => bad.reader,
			...clock,
			onShort: () => {},
			onDouble: () => {},
		});
		bad.stream.destroy(new Error("EIO"));
		await expect(power2.finished).rejects.toThrow("EIO");
	});

	test("with two devices, one that ends early fails the service and the other reader is stopped", async () => {
		const a = fakeDevice();
		const b = fakeDevice();
		const clock = fakeClock();
		let approved = 0;
		let off = 0;
		const power = startPower({
			paths: ["/dev/input/event1", "/dev/input/event2"],
			open: (path) => (path.endsWith("1") ? a.reader : b.reader),
			...clock,
			onShort: () => approved++,
			onDouble: () => off++,
		});
		// a press on the healthy device is waiting for its window when the other one ends (an unplug, or cat crashing)
		b.stream.write(press());
		await settle();
		expect(clock.pending()).toBe(1);
		a.stream.end();
		await expect(power.finished).rejects.toThrow("the input device ended");
		expect(b.closed.count).toBe(1);
		expect(clock.pending()).toBe(0);
		// a window that fires anyway runs nothing
		clock.elapse();
		expect({ approved, off }).toEqual({ approved: 0, off: 0 });
		// stop() after the failure does not turn it into a clean stop
		power.stop();
		await expect(power.finished).rejects.toThrow("the input device ended");
	});

	test("with two devices, a read error on one fails the service and the other reader is stopped", async () => {
		const a = fakeDevice();
		const b = fakeDevice();
		const power = startPower({
			paths: ["/dev/input/event1", "/dev/input/event2"],
			open: (path) => (path.endsWith("1") ? a.reader : b.reader),
			...fakeClock(),
			onShort: () => {},
			onDouble: () => {},
		});
		a.stream.destroy(new Error("EIO"));
		await expect(power.finished).rejects.toThrow("EIO");
		expect(b.closed.count).toBe(1);
	});

	test("an error that comes from closing the devices is the stop, not a failure", async () => {
		const dev = fakeDevice();
		const failing: DeviceReader = {
			events: dev.stream,
			close: () => dev.stream.destroy(new Error("destroyed by the stop")),
		};
		const power = startPower({
			paths: ["/dev/input/event1"],
			open: () => failing,
			...fakeClock(),
			onShort: () => {},
			onDouble: () => {},
		});
		power.stop();
		await expect(power.finished).resolves.toBeUndefined();
	});
});

// The real reader process on a real blocking device: a FIFO that is held open and stays silent blocks a read exactly like an input
// device that has no key event. With fs.createReadStream this is the read that kept the service from ending on SIGTERM.
describe("openDevice: a reader that is blocked in read()", () => {
	const dirs: string[] = [];
	const fds: number[] = [];
	afterEach(() => {
		for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
		for (const fd of fds.splice(0)) closeSync(fd);
	});

	function fifo(): { path: string; write(b: Buffer): void } {
		const dir = mkdtempSync(join(tmpdir(), "neo-power-fifo-"));
		dirs.push(dir);
		const path = join(dir, "event");
		execFileSync("mkfifo", [path]);
		// read-write keeps a writer on the FIFO without blocking: the reader never sees EOF and blocks in read()
		const fd = openSync(path, constants.O_RDWR);
		fds.push(fd);
		return { path, write: (b) => void writeSync(fd, b) };
	}

	test("it delivers the events, and stop() ends it promptly although read() is blocked", async () => {
		const f = fifo();
		const clock = fakeClock();
		let approved = 0;
		let doubles = 0;
		const power = startPower({
			paths: [f.path],
			open: (p) => openDevice(p, CAT),
			...clock,
			onShort: () => approved++,
			onDouble: () => doubles++,
		});
		f.write(press());
		for (let i = 0; i < 100 && clock.pending() === 0; i++)
			await new Promise((r) => setTimeout(r, 20));
		expect(clock.pending()).toBe(1);
		const started = Date.now();
		power.stop();
		await expect(power.finished).resolves.toBeUndefined();
		expect(Date.now() - started).toBeLessThan(2000);
		clock.elapse();
		expect({ approved, doubles }).toEqual({ approved: 0, doubles: 0 });
	});

	test("close() twice is harmless, and a reader that cannot start ends the stream with an error", async () => {
		const f = fifo();
		const reader = openDevice(f.path, CAT);
		reader.close();
		reader.close();
		for await (const _ of reader.events) {
			// ends when the process is gone
		}
		const missing = openDevice(f.path, "/nonexistent/reader");
		await expect(
			(async () => {
				for await (const _ of missing.events) {
					// never gets a chunk
				}
			})(),
		).rejects.toThrow(/ENOENT/);
	});
});
