/** Helpers shared by the SFTP tests: a temporary folder served by the fake server and a client on it. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { SftpClient, type SftpOptions } from "./client.js";
import {
	createFakeSftpServer,
	type FakeSftpOptions,
	type FakeSftpServer,
} from "./fake-server.js";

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
