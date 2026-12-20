import type { ExecResult, ExecSpec } from "../ports.js";

// The mock's `docker exec`: nothing runs. A small script language is answered the way a busybox shell would: `echo` (with
// `>&2`), `exit`, `sleep`, `pwd`, `true`, `false`, `yes <word> | head -c <n>` and `npm` (test, install, ci, run build: they succeed,
// so an app can be built and tested on the mock host), separated by `;`. Anything else is
// "not found" (127), so a test sees at once that it asked the mock for something it does not do.

const unquote = (text: string): string =>
	/^(["']).*\1$/.test(text) ? text.slice(1, -1) : text;

export function mockExec(spec: ExecSpec): ExecResult {
	const [shell, flag, script] = spec.argv;
	const text =
		(shell === "sh" || shell === "bash" || shell === "/bin/sh") && flag === "-c"
			? (script ?? "")
			: spec.argv.join(" ");
	let stdout = "";
	let stderr = "";
	let code: number | null = 0;
	let timedOut = false;
	let elapsedMs = 0;
	for (const raw of text.split(";")) {
		const statement = raw.trim();
		if (statement === "") continue;
		const word = statement.split(/\s+/)[0] ?? "";
		const rest = statement.slice(word.length).trim();
		if (word === "echo") {
			const toStderr = / ?>&2$/.test(rest);
			const line = `${unquote(rest.replace(/ ?>&2$/, ""))}\n`;
			if (toStderr) stderr += line;
			else stdout += line;
			code = 0;
		} else if (word === "exit") {
			code = Number(rest || 0);
			break;
		} else if (word === "sleep") {
			elapsedMs += Number(rest) * 1000;
			if (elapsedMs > spec.timeoutMs) {
				timedOut = true;
				code = 137;
				break;
			}
			code = 0;
		} else if (word === "pwd") {
			stdout += `${spec.workdir ?? "/"}\n`;
			code = 0;
		} else if (word === "true") {
			code = 0;
		} else if (word === "false") {
			code = 1;
		} else if (word === "npm") {
			const script = /^(?:run\s+)?(\S+)/.exec(rest)?.[1] ?? "";
			if (script === "test" || script === "t") {
				stdout += `> app@0.0.0 test\n> vitest run\n\n Test Files  1 passed (1)\n      Tests  2 passed (2)\n`;
				code = 0;
			} else if (["install", "i", "ci"].includes(script)) {
				stdout += "added 120 packages, and audited 121 packages in 4s\n";
				code = 0;
			} else if (script === "build" && /^run\b/.test(rest)) {
				stdout += "> app@0.0.0 build\n> vite build\n\nbuilt in 1.2s\n";
				code = 0;
			} else {
				stderr += `npm error Missing script: "${script}"\n`;
				code = 1;
			}
		} else if (word === "yes") {
			const m = /^yes (\S+) \| head -c (\d+)$/.exec(statement);
			if (!m) {
				stderr += `sh: ${statement}: not supported by the mock\n`;
				code = 2;
				continue;
			}
			const unit = `${unquote(m[1] as string)}\n`;
			stdout += unit
				.repeat(Math.ceil(Number(m[2]) / unit.length))
				.slice(0, Number(m[2]));
			code = 0;
		} else {
			stderr += `sh: ${word}: not found\n`;
			code = 127;
		}
	}
	const cut = (value: string) =>
		value.length > spec.maxBytes
			? { text: value.slice(0, spec.maxBytes), truncated: true }
			: { text: value, truncated: false };
	const out = cut(stdout);
	const err = cut(stderr);
	return {
		code,
		stdout: out.text,
		stderr: err.text,
		truncated: { stdout: out.truncated, stderr: err.truncated },
		timedOut,
	};
}
