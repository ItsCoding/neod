import type { DumpEngine } from "@neo/shared";

// The commands neo runs inside a database container (B5). They are constants: nothing of a request, a setting or a container is
// interpolated into them, so there is nothing to quote and nothing to inject. A credential the commands need is read by the
// script itself from the container's own environment (or from the file its `..._FILE` variable names) and handed to the database
// client through the client's own environment variable (`PGPASSWORD`, `MYSQL_PWD`): never as an argument, so it is on no command
// line, neither on the host nor in the container, and never reaches neo, a log or an error message.

/** The names (never the values) of the environment variables of a container, one per line. Values stay inside the container. */
export const ENV_KEYS_SCRIPT =
	"env | sed -n 's/^\\([A-Za-z_][A-Za-z0-9_]*\\)=.*/\\1/p'";

const POSTGRES_ENV = [
	'u="${POSTGRES_USER:-postgres}"',
	'if [ -n "${POSTGRES_PASSWORD:-}" ]; then PGPASSWORD="$POSTGRES_PASSWORD"; export PGPASSWORD',
	'elif [ -n "${POSTGRES_PASSWORD_FILE:-}" ] && [ -r "$POSTGRES_PASSWORD_FILE" ]; then PGPASSWORD="$(cat "$POSTGRES_PASSWORD_FILE")"; export PGPASSWORD',
	"fi",
];

const MYSQL_ENV = [
	'p="${MARIADB_ROOT_PASSWORD:-${MYSQL_ROOT_PASSWORD:-}}"',
	'if [ -z "$p" ]; then f="${MARIADB_ROOT_PASSWORD_FILE:-${MYSQL_ROOT_PASSWORD_FILE:-}}"; if [ -n "$f" ] && [ -r "$f" ]; then p="$(cat "$f")"; fi; fi',
	'if [ -n "$p" ]; then MYSQL_PWD="$p"; export MYSQL_PWD; fi',
];

/** Waits (at most a minute) until the server answers: a load right after a start would meet a database that is still coming up. */
const waitFor = (probe: string): string[] => [
	"i=0",
	`while [ "$i" -lt 60 ]; do if ${probe} >/dev/null 2>&1; then break; fi; i=$((i + 1)); sleep 1; done`,
];

export const POSTGRES_DUMP_SCRIPT = [
	...POSTGRES_ENV,
	'exec pg_dumpall --clean --if-exists -U "$u"',
].join("\n");

export const MYSQL_DUMP_SCRIPT = [
	...MYSQL_ENV,
	"if command -v mariadb-dump >/dev/null 2>&1; then d=mariadb-dump; else d=mysqldump; fi",
	'exec "$d" -u root --all-databases --single-transaction --routines --events',
].join("\n");

/**
 * The dump is piped in as the script's standard input; `-d postgres` is the database that always exists (the dump drops the others).
 * psql stops at the first error (`ON_ERROR_STOP`) and the load fails with it: a database that could not be dropped (it has
 * connections) or an extension the image lacks is a failed load, never a loaded one. pg_dumpall also drops and creates again
 * the role that does the load, which Postgres refuses ("current user cannot be dropped", "role already exists"). Those two
 * statements, and only those, are taken out of the input before it reaches psql (the role is there already; its `ALTER ROLE`
 * stays). `sed` is needed for that, and a user name with characters the filter would have to escape is refused up front.
 */
export const POSTGRES_LOAD_SCRIPT = [
	...POSTGRES_ENV,
	'case "$u" in ""|*[!A-Za-z0-9_-]*) echo "the database user name has characters neod does not load a dump for" >&2; exit 2;; esac',
	'command -v sed >/dev/null 2>&1 || { echo "sed is not in this container, so the dump cannot be loaded" >&2; exit 2; }',
	...waitFor('pg_isready -q -U "$u"'),
	'sed -e "/^DROP ROLE IF EXISTS \\"\\{0,1\\}$u\\"\\{0,1\\};\\$/d" -e "/^CREATE ROLE \\"\\{0,1\\}$u\\"\\{0,1\\};\\$/d" | psql -X -q -v ON_ERROR_STOP=1 -U "$u" -d postgres',
].join("\n");

export const MYSQL_LOAD_SCRIPT = [
	...MYSQL_ENV,
	"if command -v mariadb >/dev/null 2>&1; then c=mariadb; a=mariadb-admin; else c=mysql; a=mysqladmin; fi",
	...waitFor('"$a" -u root ping'),
	'exec "$c" -u root',
].join("\n");

export const dumpScript = (engine: DumpEngine): string =>
	engine === "postgres" ? POSTGRES_DUMP_SCRIPT : MYSQL_DUMP_SCRIPT;

export const loadScript = (engine: DumpEngine): string =>
	engine === "postgres" ? POSTGRES_LOAD_SCRIPT : MYSQL_LOAD_SCRIPT;

/** The argv of a script in a container: the script is the one argument of `sh -c`. */
export const shArgv = (script: string): string[] => ["sh", "-c", script];

/** Sent after a MySQL / MariaDB dump is loaded: the dump holds the grant tables too. */
export const MYSQL_AFTER_LOAD = "\nFLUSH PRIVILEGES;\n";

/** Where a dump is inside the restic container and inside every snapshot. */
export const DUMPS_DIR = "/dumps";
export const dumpFileName = (service: string): string => `${service}.sql.gz`;
export const dumpPath = (service: string): string =>
	`${DUMPS_DIR}/${dumpFileName(service)}`;

/** The restic tag a snapshot carries for each dump it holds, and when its files were copied with the stack stopped. */
export const DUMP_TAG_PREFIX = "dump:";
export const dumpTag = (service: string): string =>
	`${DUMP_TAG_PREFIX}${service}`;
export const STOPPED_TAG = "stopped";
