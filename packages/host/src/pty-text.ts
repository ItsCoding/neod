import { spawn } from "@lydell/node-pty";

/** A program under a pseudo-terminal whose output is read as text (the enrolment of a machine's terminal key reads prompts). */
export interface TextPty {
	onData(cb: (text: string) => void): void;
	onExit(cb: (code: number | null) => void): void;
	write(text: string): void;
	kill(): void;
}

/** Starts a program under a pseudo-terminal with exactly this environment. A seam: tests pass a fake. */
export type SpawnTextPty = (
	file: string,
	args: string[],
	env: Record<string, string>,
) => TextPty;

export const spawnTextPty: SpawnTextPty = (file, args, env) => {
	const pty = spawn(file, args, {
		name: "xterm-256color",
		cols: 200,
		rows: 24,
		env,
		encoding: "utf8",
	});
	return {
		onData: (cb) => {
			pty.onData((data) => cb(String(data)));
		},
		onExit: (cb) => {
			pty.onExit(({ exitCode, signal }) => cb(signal ? null : exitCode));
		},
		write: (text) => pty.write(text),
		kill: () => pty.kill(),
	};
};
