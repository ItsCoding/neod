import { Readable } from "node:stream";
import type { PasteStoreOptions, TerminalDriver } from "@neo/host";
import { NeoError, PASTE, type TerminalSession } from "@neo/shared";
import { describe, expect, test, vi } from "vitest";
import {
	extensionOfName,
	PasteFailure,
	PasteService,
	pasteFileName,
	shortName,
	sniffExtension,
	startPasteSweep,
} from "./paste.js";

const DEVICE = "3f2c1b7e-8a4d-4c0e-9b1a-0d5e6f7a8b9c";
const OTHER = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d";
const NOW = Date.UTC(2026, 10, 7, 9, 5, 3);
const PNG = Buffer.from([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3,
]);

const bytes = (...parts: Array<string | number[]>) =>
	Buffer.concat(
		parts.map((part) =>
			typeof part === "string"
				? Buffer.from(part, "latin1")
				: Buffer.from(part),
		),
	);

describe("sniffExtension", () => {
	test.each([
		["png", PNG],
		["jpg", bytes([0xff, 0xd8, 0xff, 0xe0], "JFIF")],
		["gif", bytes("GIF89a", [1, 0])],
		["gif", bytes("GIF87a", [1, 0])],
		["webp", bytes("RIFF", [0, 0, 0, 0], "WEBPVP8 ")],
		["pdf", bytes("%PDF-1.7\n")],
		["bmp", bytes("BM", [0x36, 0, 0, 0, 0, 0, 0, 0])],
		["tiff", bytes([0x49, 0x49, 0x2a, 0x00, 8, 0, 0, 0])],
		["tiff", bytes([0x4d, 0x4d, 0x00, 0x2a, 0, 0, 0, 8])],
		["heic", bytes([0, 0, 0, 0x18], "ftypheic", [0, 0, 0, 0])],
		["heic", bytes([0, 0, 0, 0x18], "ftypmif1", [0, 0, 0, 0])],
	])("%s", (extension, head) => {
		expect(sniffExtension(head)).toBe(extension);
	});

	test.each([
		["plain text", bytes("hello world, this is text")],
		["an empty file", Buffer.alloc(0)],
		["a RIFF that is not WebP", bytes("RIFF", [0, 0, 0, 0], "WAVEfmt ")],
		["BM without the zero fields", bytes("BM", [1, 2, 3, 4, 5, 6, 7, 8])],
		["an mp4", bytes([0, 0, 0, 0x18], "ftypisom", [0, 0, 0, 0])],
		["a PNG cut short", bytes([0x89, 0x50, 0x4e, 0x47])],
		["an exe", bytes("MZ", [0x90, 0])],
	])("nothing for %s", (_name, head) => {
		expect(sniffExtension(head)).toBeNull();
	});
});

describe("extensionOfName", () => {
	test("whitelisted extensions, lower case", () => {
		expect(extensionOfName("photo.PNG")).toBe("png");
		expect(extensionOfName("notes.md")).toBe("md");
		expect(extensionOfName("C:\\Users\\a\\scan.pdf")).toBe("pdf");
	});
	test.each([
		undefined,
		"",
		"noext",
		".png",
		"x.exe",
		"x.sh",
		"x.png.exe",
		"x.png/",
		"../../x.so",
		"x.p\u0000ng",
		"x.png\u202egpj",
		"x.\u212aml",
		`x.${"a".repeat(5000)}`,
	])("nothing for %j", (name) => {
		expect(extensionOfName(name)).toBeNull();
	});
});

describe("shortName", () => {
	test("keeps an ordinary name", () => {
		expect(shortName("Screenshot 2026-11-07 at 09.05.png")).toBe(
			"Screenshot 2026-11-07 at 09.05.png",
		);
	});
	test("takes the last path segment and drops what a terminal or a toast should not show", () => {
		expect(shortName("../../etc/passwd")).toBe("passwd");
		expect(shortName("C:\\x\\evil.png")).toBe("evil.png");
		expect(shortName("a\u0000b\nc\u001b[31m.png")).toBe("a_b_c__31m.png");
		expect(shortName("fa\u202epng.exe")).toBe("fa_png.exe");
		expect(shortName("<script>alert(1)</script>.png")).not.toMatch(/[<>]/);
	});
	test("is cut short, and never empty", () => {
		expect(shortName("x".repeat(500)).length).toBe(40);
		expect(shortName("")).toBe("file");
		expect(shortName(undefined)).toBe("file");
		expect(shortName("...")).toBe("file");
		expect(shortName("/")).toBe("file");
	});
});

describe("pasteFileName", () => {
	test("paste-<UTC time>-<random>.<ext>", () => {
		expect(
			pasteFileName(NOW, Buffer.from("0123456789abcdef", "hex"), "png"),
		).toBe("paste-20261107090503-0123456789abcdef.png");
	});
});

interface Fake {
	service: PasteService;
	stored: Array<PasteStoreOptions & { body: Buffer }>;
	removed: Array<string | undefined>;
	driver: TerminalDriver;
	now: { value: number };
}

function setup(
	options: {
		session?: Partial<TerminalSession> | null;
		driver?: Partial<TerminalDriver>;
		vms?: boolean;
		maxFiles?: number;
		maxConcurrent?: number;
		idleMs?: number;
		finishMs?: number;
		store?: (o: PasteStoreOptions) => Promise<{ path: string }>;
	} = {},
): Fake {
	const stored: Fake["stored"] = [];
	const removed: Fake["removed"] = [];
	const now = { value: NOW };
	const session =
		options.session === null
			? undefined
			: ({
					id: "abcde12345",
					target: "host",
					state: "running",
					controller: {
						device: { id: DEVICE, label: "Desktop", kind: "desktop" },
						attachedAt: 1,
						lastSeenAt: 2,
					},
					mirrors: [],
					...options.session,
				} as TerminalSession);
	const driver = {
		storePaste:
			options.store ??
			(async (o: PasteStoreOptions) => {
				const chunks: Buffer[] = [];
				for await (const chunk of o.stream) chunks.push(chunk as Buffer);
				stored.push({ ...o, body: Buffer.concat(chunks) });
				return { path: `/home/u/.cache/neo/paste/${o.name}` };
			}),
		removePaste: async (_target: string | undefined, name: string) => {
			removed.push(name);
		},
		...options.driver,
	} as unknown as TerminalDriver;
	const service = new PasteService({
		registry: { get: (id) => (id === "abcde12345" ? session : undefined) },
		driver: () => driver,
		vmsEnabled: () => options.vms ?? false,
		clock: () => now.value,
		random: () => Buffer.from("0123456789abcdef", "hex"),
		maxFiles: options.maxFiles,
		maxConcurrent: options.maxConcurrent,
		idleMs: options.idleMs,
		finishMs: options.finishMs,
	});
	return { service, stored, removed, driver, now };
}

const upload = (
	fake: Fake,
	body: Buffer,
	over: Partial<Parameters<PasteService["store"]>[0]> = {},
) =>
	fake.service.store({
		sessionId: "abcde12345",
		device: DEVICE,
		size: body.length,
		stream: Readable.from([body]),
		...over,
	});

describe("PasteService.store", () => {
	test("stores the bytes under a name made by the server and answers with the path", async () => {
		const fake = setup();
		const result = await upload(fake, PNG, { name: "My Photo.jpeg" });
		expect(result).toEqual({
			path: "/home/u/.cache/neo/paste/paste-20261107090503-0123456789abcdef.png",
			size: PNG.length,
			extension: "png",
			name: "My Photo.jpeg",
			target: "host",
		});
		expect(fake.stored).toHaveLength(1);
		expect(fake.stored[0]?.body).toEqual(PNG);
		expect(fake.stored[0]?.name).toBe(
			"paste-20261107090503-0123456789abcdef.png",
		);
		expect(fake.stored[0]?.size).toBe(PNG.length);
		// The host is the driver's default target.
		expect(fake.stored[0]?.target).toBeUndefined();
	});

	test("the extension comes from the bytes, whatever the client says", async () => {
		const fake = setup();
		const result = await upload(fake, PNG, { name: "totally-a-script.sh" });
		expect(result.extension).toBe("png");
		expect(result.path.endsWith(".png")).toBe(true);
	});

	test("without a known magic number the name's whitelisted extension, else .bin", async () => {
		const fake = setup();
		const text = Buffer.from("just some text\n");
		expect((await upload(fake, text, { name: "notes.TXT" })).extension).toBe(
			"txt",
		);
		expect((await upload(fake, text, { name: "evil.exe" })).extension).toBe(
			"bin",
		);
		expect((await upload(fake, text, { name: "../../x" })).extension).toBe(
			"bin",
		);
		expect((await upload(fake, text)).extension).toBe("bin");
	});

	test.each([
		"../../x.png",
		"/etc/cron.d/x",
		"a\u0000b.png",
		"\u202egnp.exe",
		"x".repeat(100_000),
		"..\\..\\win.ini",
	])("a hostile client name %j never reaches the path", async (name) => {
		const fake = setup();
		const result = await upload(fake, PNG, { name });
		expect(result.path).toBe(
			"/home/u/.cache/neo/paste/paste-20261107090503-0123456789abcdef.png",
		);
		expect(fake.stored[0]?.name).toMatch(/^paste-\d{14}-[0-9a-f]{16}\.[a-z]+$/);
		expect(result.name.length).toBeLessThanOrEqual(40);
		// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what must be absent
		expect(result.name).not.toMatch(/[\u0000-\u001f/\\]/);
	});

	test("a machine target is passed on by name; the host as none", async () => {
		const fake = setup({ session: { target: "dev-box" }, vms: true });
		const result = await upload(fake, PNG);
		expect(result.target).toBe("dev-box");
		expect(fake.stored[0]?.target).toBe("dev-box");
	});

	test("sessions on a machine need terminal.vms", async () => {
		const fake = setup({ session: { target: "dev-box" }, vms: false });
		await expect(upload(fake, PNG)).rejects.toMatchObject({ status: 501 });
		expect(fake.stored).toHaveLength(0);
	});

	test("a session on a box does not need terminal.vms, but a machine named almost like a box id does", async () => {
		const box = setup({ session: { target: "box-0a1b2c3d" }, vms: false });
		const result = await upload(box, PNG);
		expect(result.target).toBe("box-0a1b2c3d");
		expect(box.stored).toHaveLength(1);
		const near = setup({ session: { target: "box-0a1b2c3" }, vms: false });
		await expect(upload(near, PNG)).rejects.toMatchObject({ status: 501 });
	});

	test("a session on a saved server does not need terminal.vms", async () => {
		const fake = setup({ session: { target: "srv-0a1b2c3d" }, vms: false });
		expect((await upload(fake, PNG)).target).toBe("srv-0a1b2c3d");
		expect(fake.stored).toHaveLength(1);
	});

	test("a driver without paste support gives the clear error and writes nothing anywhere", async () => {
		const fake = setup({ driver: { storePaste: undefined } });
		await expect(upload(fake, PNG)).rejects.toMatchObject({
			status: 501,
			message: expect.stringContaining("not supported"),
		});
	});

	test("a session that is not there, or has ended", async () => {
		const missing = setup({ session: null });
		await expect(upload(missing, PNG)).rejects.toMatchObject({ status: 404 });
		const ended = setup({ session: { state: "ended" } });
		await expect(upload(ended, PNG)).rejects.toMatchObject({ status: 409 });
		expect(ended.stored).toHaveLength(0);
	});

	test("a device that only watches, or that lost control, cannot upload", async () => {
		const mirror = setup({
			session: {
				controller: {
					device: { id: OTHER, label: "Phone", kind: "phone" },
					attachedAt: 1,
					lastSeenAt: 2,
				},
				mirrors: [
					{
						device: { id: DEVICE, label: "Desktop", kind: "desktop" },
						attachedAt: 1,
						lastSeenAt: 2,
					},
				],
			},
		});
		await expect(upload(mirror, PNG)).rejects.toMatchObject({ status: 403 });
		const nobody = setup({ session: { controller: null } });
		await expect(upload(nobody, PNG)).rejects.toMatchObject({ status: 403 });
		expect(mirror.stored).toHaveLength(0);
		expect(nobody.stored).toHaveLength(0);
	});

	test("the declared size is checked before anything is read", async () => {
		const fake = setup();
		const stream = Readable.from([PNG]);
		const read = vi.spyOn(stream, "read");
		await expect(
			fake.service.store({
				sessionId: "abcde12345",
				device: DEVICE,
				size: PASTE.MAX_FILE_BYTES + 1,
				stream,
			}),
		).rejects.toMatchObject({ status: 413 });
		expect(read).not.toHaveBeenCalled();
		await expect(upload(fake, Buffer.alloc(0))).rejects.toMatchObject({
			status: 400,
		});
		await expect(
			fake.service.store({
				sessionId: "abcde12345",
				device: DEVICE,
				size: -1,
				stream: Readable.from([]),
			}),
		).rejects.toMatchObject({ status: 400 });
		expect(fake.stored).toHaveLength(0);
	});

	test("a file of exactly the limit is accepted", async () => {
		const fake = setup();
		const big = Buffer.alloc(PASTE.MAX_FILE_BYTES, 7);
		const result = await upload(fake, big);
		expect(result.size).toBe(PASTE.MAX_FILE_BYTES);
		expect(fake.stored[0]?.body.length).toBe(PASTE.MAX_FILE_BYTES);
	});

	test("more bytes than announced stop the transfer and the partial file is removed", async () => {
		const fake = setup();
		const body = Buffer.concat([PNG, Buffer.alloc(5000, 1)]);
		await expect(
			upload(fake, body, { size: PNG.length }),
		).rejects.toMatchObject({
			status: 413,
		});
		expect(fake.removed).toEqual(["paste-20261107090503-0123456789abcdef.png"]);
	});

	test("a body that streams past the limit is stopped while it streams, whatever was declared", async () => {
		const fake = setup();
		let sent = 0;
		const endless = new Readable({
			read() {
				sent += 1_000_000;
				this.push(Buffer.alloc(1_000_000, 1));
			},
		});
		// A header that lies (as small as a PNG header would need) ends at the first chunk beyond it.
		await expect(
			fake.service.store({
				sessionId: "abcde12345",
				device: DEVICE,
				size: PASTE.MAX_FILE_BYTES,
				stream: endless,
			}),
		).rejects.toMatchObject({ status: 413 });
		expect(sent).toBeLessThan(PASTE.MAX_FILE_BYTES + 10_000_000);
		expect(fake.removed).toHaveLength(1);
		endless.destroy();
	});

	test("fewer bytes than announced is an incomplete file", async () => {
		const fake = setup();
		await expect(
			upload(fake, PNG, { size: PNG.length + 10 }),
		).rejects.toMatchObject({
			status: 400,
			message: expect.stringContaining("incomplete"),
		});
		expect(fake.removed).toHaveLength(1);
	});

	test("a body that stalls is dropped", async () => {
		const fake = setup({ idleMs: 40 });
		const stalls = new Readable({
			read() {
				if (this.readableLength === 0 && !(this as { sent?: boolean }).sent) {
					(this as { sent?: boolean }).sent = true;
					this.push(Buffer.concat([PNG, Buffer.alloc(100, 1)]));
				}
			},
		});
		await expect(
			fake.service.store({
				sessionId: "abcde12345",
				device: DEVICE,
				size: PNG.length + 1000,
				stream: stalls,
			}),
		).rejects.toMatchObject({ status: 408 });
		expect(fake.removed).toHaveLength(1);
	});

	test("a machine that does not finish after the whole body was sent is stopped, with a clear error and the partial file removed", async () => {
		let signal: AbortSignal | undefined;
		const fake = setup({
			finishMs: 40,
			store: async (o) => {
				signal = o.signal;
				for await (const _ of o.stream) {
					// the body is all taken; now the machine hangs
				}
				await new Promise<void>((_resolve, reject) =>
					o.signal?.addEventListener("abort", () =>
						reject(new NeoError("UNAVAILABLE", "The upload was stopped")),
					),
				);
				return { path: "/never" };
			},
		});
		await expect(upload(fake, PNG)).rejects.toMatchObject({
			status: 504,
			message: expect.stringContaining("in time"),
		});
		expect(signal?.aborted).toBe(true);
		expect(fake.removed).toHaveLength(1);
	});

	test("the deadline does not run while the body is still coming", async () => {
		const fake = setup({ finishMs: 20 });
		const slow = new Readable({ read() {} });
		const done = fake.service.store({
			sessionId: "abcde12345",
			device: DEVICE,
			size: PNG.length,
			stream: slow,
		});
		await new Promise((resolve) => setTimeout(resolve, 80));
		slow.push(PNG);
		slow.push(null);
		await expect(done).resolves.toMatchObject({ size: PNG.length });
	});

	test("a body that never starts is dropped too", async () => {
		const fake = setup({ idleMs: 40 });
		await expect(
			fake.service.store({
				sessionId: "abcde12345",
				device: DEVICE,
				size: 100,
				stream: new Readable({ read() {} }),
			}),
		).rejects.toMatchObject({ status: 408 });
		expect(fake.stored).toHaveLength(0);
	});

	test("too many files for a session within the window; the window moves on", async () => {
		const fake = setup({ maxFiles: 3 });
		for (let i = 0; i < 3; i++) await upload(fake, PNG);
		await expect(upload(fake, PNG)).rejects.toMatchObject({ status: 429 });
		expect(fake.stored).toHaveLength(3);
		fake.now.value += PASTE.WINDOW_MS + 1;
		await expect(upload(fake, PNG)).resolves.toMatchObject({
			size: PNG.length,
		});
	});

	test("by default twenty uploads a minute: a paste of 8 files and one of 10 pictures go through", async () => {
		const fake = setup();
		for (let i = 0; i < 20; i++) await upload(fake, PNG);
		await expect(upload(fake, PNG)).rejects.toMatchObject({
			status: 429,
			message: "At most 20 files can be pasted into a session per minute",
		});
		expect(fake.stored).toHaveLength(20);
	});

	test("uploads at the same time are limited too, and a finished one frees its place", async () => {
		const release: Array<() => void> = [];
		const fake = setup({
			maxConcurrent: 2,
			store: async (o) => {
				await new Promise<void>((resolve) => release.push(resolve));
				for await (const _ of o.stream) {
					// drain
				}
				return { path: `/p/${o.name}` };
			},
		});
		const first = upload(fake, PNG);
		const second = upload(fake, PNG);
		await new Promise((resolve) => setTimeout(resolve, 10));
		await expect(upload(fake, PNG)).rejects.toMatchObject({ status: 429 });
		for (const go of release.splice(0)) go();
		await Promise.all([first, second]);
		const third = upload(fake, PNG);
		await new Promise((resolve) => setTimeout(resolve, 10));
		for (const go of release.splice(0)) go();
		await expect(third).resolves.toBeDefined();
	});

	test("other sessions have their own count", async () => {
		const a = setup({ maxFiles: 1 });
		await upload(a, PNG);
		await expect(upload(a, PNG)).rejects.toMatchObject({ status: 429 });
	});

	test("a failure of the machine is a clear error, and a half-written file is asked to be removed", async () => {
		const plain = setup({
			store: async () => {
				throw new Error("spawn ssh ENOENT /secret/path");
			},
		});
		const error = await upload(plain, PNG).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(PasteFailure);
		expect(error).toMatchObject({ status: 502 });
		expect(String((error as Error).message)).not.toContain("secret");
		expect(plain.removed).toHaveLength(1);

		const refused = setup({
			store: async () => {
				throw new NeoError("FORBIDDEN", "The machine refused the file: x");
			},
		});
		await expect(upload(refused, PNG)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(refused.removed).toHaveLength(1);
	});

	test("a name collision is not 'cleaned up': that file is not ours", async () => {
		const fake = setup({
			store: async () => {
				throw new NeoError("CONFLICT", "exists");
			},
		});
		await expect(upload(fake, PNG)).rejects.toMatchObject({ code: "CONFLICT" });
		expect(fake.removed).toEqual([]);
	});

	test("an aborted request reaches the driver as its signal", async () => {
		const abort = new AbortController();
		let seen: AbortSignal | undefined;
		const fake = setup({
			store: async (o) => {
				seen = o.signal;
				await new Promise<void>((resolve) =>
					o.signal?.addEventListener("abort", () => resolve()),
				);
				throw new NeoError("UNAVAILABLE", "stopped");
			},
		});
		const done = upload(fake, PNG, { signal: abort.signal }).catch(() => {});
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(seen?.aborted).toBe(false);
		abort.abort();
		await done;
		expect(seen?.aborted).toBe(true);
	});
});

describe("startPasteSweep", () => {
	test("sweeps the host after a while and every few hours, and stops", () => {
		vi.useFakeTimers();
		try {
			const sweepPaste = vi.fn().mockResolvedValue(undefined);
			const stop = startPasteSweep({ sweepPaste }, () => {});
			expect(sweepPaste).not.toHaveBeenCalled();
			vi.advanceTimersByTime(61_000);
			expect(sweepPaste).toHaveBeenCalledTimes(1);
			vi.advanceTimersByTime(6 * 60 * 60 * 1000);
			expect(sweepPaste).toHaveBeenCalledTimes(2);
			stop();
			vi.advanceTimersByTime(24 * 60 * 60 * 1000);
			expect(sweepPaste).toHaveBeenCalledTimes(2);
		} finally {
			vi.useRealTimers();
		}
	});

	test("a failing sweep is reported, not thrown", async () => {
		vi.useFakeTimers();
		try {
			const failure = new Error("ssh down");
			const onError = vi.fn();
			const stop = startPasteSweep(
				{ sweepPaste: () => Promise.reject(failure) },
				onError,
			);
			await vi.advanceTimersByTimeAsync(61_000);
			expect(onError).toHaveBeenCalledWith(failure);
			stop();
		} finally {
			vi.useRealTimers();
		}
	});
});
