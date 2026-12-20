/**
 * The usual first-run failure on a development machine is a default folder under /var/lib/neo that the account cannot create.
 * Node's own report of it is a stack trace; this one line, printed before it, names the folder.
 *
 * Only a start can fail this way: once the server is listening (`listening`), an unrelated error at run time gets no hint.
 */
export function folderFailureText(
	error: unknown,
	listening = false,
): string | undefined {
	if (listening) return undefined;
	const failure = error as Partial<NodeJS.ErrnoException> | null;
	if (!failure?.path || !failure.code) return undefined;
	if (!["EACCES", "EPERM", "ENOENT", "EROFS", "ENOTDIR"].includes(failure.code))
		return undefined;
	const what =
		failure.syscall === "mkdir" || failure.syscall === "mkdtemp"
			? "create the folder"
			: "use";
	return `neod could not ${what} ${failure.path} (${failure.code}) while starting. Point the NEO_*_DIR, NEO_*_ROOT or NEO_*_STATE setting that holds it at a folder this account can write to.`;
}
