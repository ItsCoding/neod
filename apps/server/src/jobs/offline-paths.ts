/**
 * What an `offline` job unit (one that reads images of unknown origin) cannot see: neo's vault key, its recovery blob, the
 * database and its journals, the uploads and `/etc/neo`. One list for `main.ts` (the real `SystemdRunner`) and for the tests
 * that model the sandbox: a job kind that opens the database or the key file itself does not work on a real host.
 */
export function offlineInaccessiblePaths(env: {
	NEO_SECRET_KEY: string;
	NEO_DB: string;
	NEO_UPLOADS_DIR: string;
}): string[] {
	return [
		env.NEO_SECRET_KEY,
		`${env.NEO_SECRET_KEY}.recovery`,
		env.NEO_DB,
		`${env.NEO_DB}-wal`,
		`${env.NEO_DB}-shm`,
		`${env.NEO_DB}-journal`,
		env.NEO_UPLOADS_DIR,
		"/etc/neo",
	];
}
