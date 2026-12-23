// Rewriting a user's `authorized_keys` without losing a line of somebody else. The file is bytes, not text: a comment may be
// Latin-1, and GNU grep in a UTF-8 locale leaves such a line out and still exits 0; with a NUL byte grep prints "binary file
// matches" in place of the lines. Shared by the scripts that run on a machine and on a saved server.

/**
 * Shell lines for a `set -e` script, with GNU, busybox and BSD tools. In: `$file` (the key file), `$tmp` and `$mine` (two work files
 * that the script removes), `$own` (a basic regular expression that only neod's lines match). Out: every other line of `$file` in
 * `$tmp`, byte for byte (a missing last newline is added), neod's lines in `$mine`. The two are then counted against the file: when
 * the bytes do not add up, a line was lost or cut, the script stops with status 71 and `$file` must stay as it is.
 */
export const SPLIT_AUTHORIZED_KEYS: readonly string[] = [
	// status 1 is "no such line"; anything else is a failed read or write
	'LC_ALL=C grep -a -v "$own" "$file" > "$tmp" || [ "$?" -eq 1 ]',
	'LC_ALL=C grep -a "$own" "$file" > "$mine" || [ "$?" -eq 1 ]',
	"added=0",
	'if [ -s "$file" ] && [ "$(($(tail -c 1 "$file" | wc -l)))" -eq 0 ]; then added=1; fi',
	'[ "$(($(wc -c < "$tmp") + $(wc -c < "$mine")))" -eq "$(($(wc -c < "$file") + added))" ] || exit 71',
];
