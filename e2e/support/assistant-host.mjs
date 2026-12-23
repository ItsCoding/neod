import { appendFileSync } from "node:fs";

// What the Assistant specs add to the mock host (see assistant-host-hooks.mjs): a host shell that runs nothing (it logs the command
// and answers with fixed text; a command with `sleep` waits until Stop) and scripted answers for the guest commands the Debian
// scenario runs through the mock guest agent.

const SHELL_LOG = process.env.NEO_E2E_SHELL_LOG;

function createFakeShell() {
	return {
		async run(run) {
			if (SHELL_LOG)
				appendFileSync(
					SHELL_LOG,
					`${JSON.stringify({ command: run.command, cwd: run.cwd ?? null })}\n`,
				);
			if (run.command.includes("sleep")) {
				await new Promise((resolve) => {
					if (run.signal.aborted) return resolve();
					run.signal.addEventListener("abort", () => resolve(), {
						once: true,
					});
				});
				return {
					status: "stopped",
					exitCode: null,
					output: "",
					outputBytes: 0,
					truncated: false,
					ended: true,
				};
			}
			const output = `fake host output for: ${run.command.slice(0, 60)}\n`;
			return {
				status: "exited",
				exitCode: 0,
				output,
				outputBytes: output.length,
				truncated: false,
				ended: true,
			};
		},
	};
}

export function decorateHost(host) {
	if (process.env.NEO_E2E_ASSISTANT !== "1") return host;
	host.shell = createFakeShell();
	// the host's driver is the composite one; the scripted answers belong to box 1's mock driver inside it
	const vm = typeof host.vm.on === "function" ? host.vm.on("local") : host.vm;
	if (typeof vm.onExec === "function") {
		vm.onExec(/^\/bin\/sh -c cat \/etc\/os-release/, {
			stdout:
				'PRETTY_NAME="Debian GNU/Linux 13 (trixie)"\nNAME="Debian GNU/Linux"\nVERSION_ID="13"\n',
		});
		vm.onExec(/^\/bin\/sh -c uname/, {
			stdout:
				"Linux debian 6.12.0-amd64 #1 SMP PREEMPT_DYNAMIC x86_64 GNU/Linux\n",
		});
		vm.onExec(/^\/bin\/sh -c ip /, { stdout: "inet 192.168.122.50/24\n" });
	}
	return host;
}
