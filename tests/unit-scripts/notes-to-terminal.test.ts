// "To terminal" against real shells on a pseudo terminal, without bracketed paste: whatever a code block holds, typing
// what `terminalLines` gives runs nothing. Each shell lives in a temporary folder of its own.
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { terminalLines } from "../../packages/shared/src/notes-terminal.js";

const have = (command: string) => {
	try {
		execFileSync("sh", ["-c", `command -v ${command}`], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
};

const made: string[] = [];
const children: ChildProcess[] = [];
afterAll(() => {
	for (const child of children) child.kill("SIGKILL");
	// a shell that was just killed may still be writing its history
	for (const dir of made)
		rmSync(dir, { recursive: true, force: true, maxRetries: 20 });
});

async function shellOf(command: string) {
	const home = mkdtempSync(join(tmpdir(), "neo-to-terminal-"));
	made.push(home);
	const child = spawn("script", ["-qfec", command, "/dev/null"], {
		cwd: home,
		env: {
			PATH: process.env.PATH,
			HOME: home,
			TERM: "xterm",
			LC_ALL: "C.UTF-8",
		},
	});
	children.push(child);
	let out = "";
	child.stdout.on("data", (chunk) => {
		out += chunk;
	});
	const type = (text: string) => child.stdin.write(text);
	let count = 0;
	/** Runs a command and waits for it: everything typed before has then been read. */
	const sync = async () => {
		const mark = `done-${++count}`;
		type(`: > ${mark}\r`);
		await expect.poll(() => existsSync(join(home, mark))).toBe(true);
	};
	return {
		type,
		sync,
		ran: () => existsSync(join(home, "ran")),
		seen: () => out,
	};
}

const HOSTILE = [
	"touch ran",
	"touch ran\n",
	"touch ran\r\n",
	"touch ran\r",
	"touch ran\ntouch ran\ntouch ran",
	"touch ran\u2028echo",
	"touch \\\nran",
	"echo \\\\\ntouch ran",
	"touch ran\u001b[201~\r",
	"\u001b[200~touch ran\u001b[201~\n",
	"touch ran\u0004",
	"touch ran\u000f",
	"touch ran\u0018\u0005",
	"touch ran\u0085",
	"touch ran\u009b201~\n",
	"touch ran\t\n",
	"touch ran \\ ",
	"touch ran;\n",
	"touch ran &\n",
	"cat <<EOF\ntouch ran\nEOF\n",
	"if true\nthen touch ran\nfi\n",
	"echo '\ntouch ran\n'",
	"(touch ran)\n",
	"touch ran #\u010a\u010d\u4e0a",
];

const SHELLS = [
	{ name: "bash", command: "bash --noprofile --norc -i" },
	{ name: "dash", command: "dash -i" },
	{ name: "zsh", command: "zsh -f -i" },
].filter((shell) => have(shell.name));

describe.runIf(have("script"))("To terminal, in a real shell", () => {
	it("sees a command that does run (the check works)", async () => {
		const shell = await shellOf("sh -i");
		shell.type("touch ran\n");
		await expect.poll(shell.ran).toBe(true);
	});

	it.each(SHELLS)(
		"runs nothing in $name without bracketed paste",
		async ({ name, command }) => {
			const shell = await shellOf(command);
			if (name === "bash")
				shell.type("bind 'set enable-bracketed-paste off'\r");
			if (name === "zsh") shell.type("unset zle_bracketed_paste\r");
			await shell.sync();
			for (const code of HOSTILE) {
				const found = terminalLines(code);
				if ("refused" in found) continue;
				for (const line of found.lines) {
					shell.type(line);
					// Ctrl-U drops the line that waits at the prompt; then a command shows the shell is there.
					shell.type("\u0015");
					await shell.sync();
					expect(shell.ran(), JSON.stringify([code, line])).toBe(false);
				}
			}
		},
		60_000,
	);
});
