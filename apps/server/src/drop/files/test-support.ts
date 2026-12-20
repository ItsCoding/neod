import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FilesClient } from "./client.js";
import { FilesServer } from "./server.js";

// A file server over two temporary folders and a client for it, for the tests of the file process. Not used by the server.

export interface FilesRig {
	dir: string;
	root: string;
	staging: string;
	socket: string;
	server: FilesServer;
	client: FilesClient;
	close(): Promise<void>;
}

export async function startFiles(): Promise<FilesRig> {
	// realpath: on macOS the temporary folder is behind a link, and the server wants real folders.
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "neo-ft-")));
	const root = join(dir, "root");
	const staging = join(dir, "staging");
	mkdirSync(root);
	mkdirSync(staging);
	const socket = join(dir, "s");
	const server = new FilesServer({ root, staging });
	await server.listen(socket);
	return {
		dir,
		root,
		staging,
		socket,
		server,
		client: new FilesClient({ socketPath: socket }),
		async close() {
			await server.close();
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

/** The body of a request made of `data` in pieces of `size` bytes. */
export async function* piecesOf(
	data: Uint8Array,
	size = 64 * 1024,
): AsyncGenerator<Uint8Array> {
	for (let at = 0; at < data.length; at += size) {
		yield data.subarray(at, Math.min(data.length, at + size));
	}
}
