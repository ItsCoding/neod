import { createHash } from "node:crypto";
import { PassThrough } from "node:stream";
import type { RemoteExit, RemoteProcess } from "../ports.js";
import { createMockServerApprovals } from "./claude-server-approvals.js";

// The pretend saved servers answering neod's scripts for the "Claude Code" switch: nothing runs, the answers are made from
// what was "installed" here. Told apart by words of the scripts themselves.

/** db-01 of `mock/ssh-servers.ts`: it has no tmux. */
const NO_TMUX = "192.168.1.51";

interface Installed {
	version: string;
	/** Path inside the plugin -> sha256. */
	files: Map<string, string>;
}

export function createMockClaudeServers() {
	const installed = new Map<string, Installed>();
	const approvals = createMockServerApprovals();

	const install = (address: string, stdin: string) => {
		const files = new Map<string, string>();
		let version = "";
		for (const line of stdin.split("\n")) {
			const [kind, , path = "", data = ""] = line.split(" ");
			if (kind !== "f" || !path.startsWith("neo/")) continue;
			const content = Buffer.from(data, "base64");
			files.set(
				path.slice(4),
				createHash("sha256").update(content).digest("hex"),
			);
			if (path === "neo/.claude-plugin/plugin.json")
				version = String(JSON.parse(content.toString("utf8")).version);
		}
		installed.set(address, { version, files });
	};

	const status = (address: string): string => {
		const plugin = installed.get(address);
		const path = "/home/mock/.claude/plugins/cache/neo-os/neo/mock";
		return [
			`tmux ${address === NO_TMUX ? "no" : "yes"}`,
			"cli yes",
			"jq yes",
			"perl yes",
			"homecheck ok",
			...(plugin
				? [
						`entry "neo@neo-os": [${JSON.stringify({ version: plugin.version, installPath: path })}]`,
						"enabled true",
						...[...plugin.files].map(([file, sha]) => `file ${sha} ${file}`),
					]
				: []),
			"end",
			"",
		].join("\n");
	};

	/** One script "on" the server at `address`. The listener stays until its input ends or it is killed. */
	return function run(
		address: string,
		script: string,
		args?: string[],
	): RemoteProcess {
		approvals.script(address, script, args);
		const stdin = new PassThrough();
		const stdout = new PassThrough();
		let done: (exit: RemoteExit) => void = () => {};
		const exited = new Promise<RemoteExit>((resolve) => {
			done = resolve;
		});
		let over = false;
		let gone: (() => void) | undefined;
		const finish = (code: number | null, out = "") => {
			if (over) return;
			over = true;
			gone?.();
			stdout.end(out);
			done({ code, stderr: "" });
		};
		const listening = script.includes("# neo-server:listen");
		let input = "";
		stdin.on("data", (chunk: Buffer) => {
			if (!listening) input += chunk.toString("utf8");
		});
		stdin.on("end", () => {
			if (listening) return finish(0);
			if (script.includes("plugin install neo@neo-os")) {
				install(address, input);
				return finish(0, "neo-cv:ok\n");
			}
			if (script.includes("plugin uninstall neo@neo-os")) {
				installed.delete(address);
				return finish(0, "neo-cv:ok\n");
			}
			if (script.includes("# neo-server:check"))
				return finish(0, status(address));
			// the look for running Claude sessions: none
			finish(0, "end\n");
		});
		if (listening) {
			stdout.write("ready\n");
			gone = approvals.listener(address, (line) => stdout.write(`${line}\n`));
		}
		return { stdin, stdout, exited, kill: () => finish(null) };
	};
}
