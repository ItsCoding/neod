/** Helpers shared by the SFTP tests: a temporary folder served by the fake server and a client on it. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, type Readable } from "node:stream";
import { SftpClient, type SftpOptions } from "./client.js";
import {
	createFakeSftpServer,
	type FakeSftpOptions,
	type FakeSftpServer,
} from "./fake-server.js";
import {
	decodeRequest,
	encodeResponse,
	FrameParser,
	FXP,
	type SftpRequest,
	type SftpResponse,
} from "./packets.js";

export interface Served {
	root: string;
	server: FakeSftpServer;
	client: SftpClient;
	dispose(): void;
}

export const makeRoot = (
	files: Record<string, string | Buffer> = {},
): string => {
	const root = mkdtempSync(join(tmpdir(), "neo-sftp-test-"));
	for (const [name, data] of Object.entries(files)) {
		const path = join(root, name);
		mkdirSync(join(path, ".."), { recursive: true });
		writeFileSync(path, data);
	}
	return root;
};

export async function serve(
	files: Record<string, string | Buffer> = {},
	server: Omit<FakeSftpOptions, "root"> = {},
	client: SftpOptions = {},
): Promise<Served> {
	const root = makeRoot(files);
	const fake = createFakeSftpServer({ root, ...server });
	const dispose = (): void => {
		fake.close();
		rmSync(root, { recursive: true, force: true });
	};
	try {
		const c = await SftpClient.open(fake.io, {
			name: "web-02",
			timeoutMs: 2000,
			...client,
		});
		return {
			root,
			server: fake,
			client: c,
			dispose: () => {
				c.close();
				dispose();
			},
		};
	} catch (err) {
		dispose();
		throw err;
	}
}

/** A cap for tests that are not about the cap. */
export const ANY = { maxBytes: 64 * 1024 * 1024 };

/** Everything a stream delivers, as one buffer. */
export async function collect(stream: Readable): Promise<Buffer> {
	const parts: Buffer[] = [];
	for await (const chunk of stream) parts.push(chunk as Buffer);
	return Buffer.concat(parts);
}

/** A buffer of `size` bytes that is not periodic at the chunk sizes the client uses (a wrong order or offset shows). */
export function pattern(size: number): Buffer {
	const buf = Buffer.alloc(size + 4);
	let x = 2463534242;
	for (let i = 0; i < size; i += 4) {
		x ^= x << 13;
		x ^= x >>> 17;
		x ^= x << 5;
		buf.writeUInt32LE(x >>> 0, i);
	}
	return buf.subarray(0, size);
}

export interface Scripted {
	/** The stream the client writes to; pause it and the client feels backpressure. */
	stdin: PassThrough;
	client: SftpClient;
	/** The requests that arrived since the last call. */
	take(): Array<SftpRequest & { id: number }>;
	/** Bytes towards the client, as they are. */
	raw(bytes: Buffer): Promise<void>;
	send(res: SftpResponse): Promise<void>;
}

/** Lets the streams and promises of a test run; does not use a timer, so it works with a fake clock. */
export const settle = async (): Promise<void> => {
	for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};

/**
 * A client on a server that the test plays by hand: nothing is answered until the test sends it, so the test decides when (and
 * whether) each answer comes. No files and no timers of its own.
 */
export async function scripted(
	o: SftpOptions = {},
	extensions: string[] = ["fsync@openssh.com"],
): Promise<Scripted> {
	const io = { stdin: new PassThrough(), stdout: new PassThrough() };
	const parser = new FrameParser(1024 * 1024);
	const inbox: Array<SftpRequest & { id: number }> = [];
	io.stdin.on("data", (chunk: Buffer) => {
		for (const payload of parser.push(chunk)) {
			const req = decodeRequest(payload);
			if (req.type !== FXP.INIT) inbox.push(req);
		}
	});
	const opening = SftpClient.open(io, { name: "web-02", ...o });
	const raw = async (bytes: Buffer): Promise<void> => {
		io.stdout.write(bytes);
		await settle();
	};
	const send = (res: SftpResponse): Promise<void> => raw(encodeResponse(res));
	await send({
		type: FXP.VERSION,
		version: 3,
		extensions: extensions.map((name) => ({ name, data: "1" })),
	});
	return {
		stdin: io.stdin,
		client: await opening,
		take: () => inbox.splice(0),
		raw,
		send,
	};
}
