// The entry point of neo-drop-files, the confined process that does every file operation of neo Drop (install/units/
// neo-drop-files.service). It sees two folders and nothing else that holds data: the Drop root and the staging folder.
import { rm } from "node:fs/promises";
import { FilesServer } from "./server.js";
import { checkStartupIds } from "./startup.js";

const root = process.env.NEO_DROP_FILES_ROOT ?? "/drop/root";
const staging = process.env.NEO_DROP_FILES_STAGING ?? "/drop/staging";
const idDir = process.env.NEO_DROP_FILES_ID_DIR ?? "/drop/id";
const socket = process.env.NEO_DROP_FILES_SOCKET ?? "/drop/sock/files.sock";

let server: FilesServer | undefined;

// The handlers come first, before the start-up checks and `listen`: the unit gives this process its own PID namespace, where it is
// PID 1, and the kernel drops every signal that a PID 1 has no handler for (pid_namespaces(7)): systemd's SIGTERM of a stop during
// the start would be ignored until the stop timeout ends in SIGKILL. Until the server exists there is nothing to close.
const stop = () => {
	void (server?.close() ?? Promise.resolve()).finally(() => process.exit(0));
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);

try {
	await checkStartupIds({ root, staging, idDir });
} catch (error) {
	process.stderr.write(`neo-drop-files: ${(error as Error).message}\n`);
	process.exit(2);
}

server = new FilesServer({ root, staging });
// A socket file a crashed earlier run left is removed; a live one would make `listen` fail, which is the right answer.
await rm(socket, { force: true });
await server.listen(socket);
