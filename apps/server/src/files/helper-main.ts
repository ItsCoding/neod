// Entry point of the file helper. systemd starts one per connection (install/units/neo-files-*@.service, socket
// activation with Accept=yes), so stdin and stdout are the connected unix socket:
//   node helper-main.js [--allow=/folder]... [--split=/folder]... [--group-write=/folder]...
// It reads one request from stdin and answers on stdout (protocol.ts), then exits. It is not a daemon and has no
// privileges of its own: it can do what the account it runs as can do. The host service runs as the login user (the
// account the terminal runs as); the roots service runs as the neo user and is limited to the folders named by --allow.
import { serve } from "./helper.js";
import { checkPath, createOps, withImageProjects } from "./ops.js";

const folders = (flag: string) =>
	process.argv
		.slice(2)
		.filter((arg) => arg.startsWith(`--${flag}=`))
		.map((arg) => checkPath(arg.slice(flag.length + 3)));
const allow = folders("allow");
const groupWrite = folders("group-write");
const ops = createOps(
	allow.length > 0
		? {
				allow,
				// The image projects below the stacks folder (`.images/<name>`) are units of their own, like the stacks.
				split: withImageProjects(folders("split"), groupWrite),
				groupWrite,
			}
		: {},
);
// The connection dropped (the server went away, the browser went away): remove the half-written file and go.
for (const signal of ["SIGHUP", "SIGTERM", "SIGINT", "SIGPIPE"] as const) {
	process.on(signal, () => {
		ops.cleanupSync();
		process.exit(1);
	});
}
// A closed stdout (the reader is gone) is an error on the next write; that ends the call through serve().
process.stdout.on("error", () => {});

const code = await serve(process.stdin, process.stdout, ops);
ops.cleanupSync();
process.exitCode = code;
process.stdin.destroy();
