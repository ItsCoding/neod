/**
 * The one place that builds a command string for a remote shell (ssh runs it through the login user's shell).
 * Every value that reaches tmux, ssh or the remote shell goes through here: a word is wrapped in single quotes, the
 * only quoting in which nothing but the closing quote is special, and a single quote inside it becomes `'\''`.
 */
export function shellQuote(value: string): string {
	if (value.includes("\0"))
		throw new Error("a shell word must not contain NUL");
	return `'${value.replaceAll("'", "'\\''")}'`;
}

/** `remoteCommand("tmux", "-L", "neo")` is `'tmux' '-L' 'neo'`: every word quoted, so none can start another command. */
export function remoteCommand(...words: string[]): string {
	return words.map(shellQuote).join(" ");
}
