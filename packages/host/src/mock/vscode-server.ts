import type { RunScriptResult } from "../script.js";

// The pretend saved servers answering neod's "VS Code" scripts: nothing runs (the real scripts would act on the computer the
// mock runs on). Told apart by the first line of each script, `# neo-vscode:<what>`.

/** db-01 of `mock/ssh-servers.ts`: it has no tmux (and here no systemd), so VS Code cannot be switched on. */
const NO_TMUX = "192.168.1.51";

/** Whether this is one of the scripts the pretend servers answer. */
export const isVsCodeScript = (script: string): boolean =>
	script.startsWith("# neo-vscode:");

export function mockVsCodeScript(
	address: string,
	script: string,
): RunScriptResult {
	const what = /^# neo-vscode:([a-z]+)/.exec(script)?.[1];
	const lines =
		what === "check" || what === "detect"
			? [
					"OS Linux",
					"ARCH x86_64",
					"FETCH curl",
					"HASH yes",
					"TAR yes",
					`TMUX ${address === NO_TMUX ? "no" : "yes"}`,
					"SYSTEMD no",
					"FREEKB 9000000",
					"OK detected",
				]
			: what === "probe"
				? ["STOPPED"]
				: ["OK done"];
	return { code: 0, stdout: `${lines.join("\n")}\n`, stderr: "" };
}
