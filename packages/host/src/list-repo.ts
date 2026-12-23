/**
 * The listing of a target's sessions with the Git repository around each pane's folder, in the one call:
 * `sh -c <script> neo-list <tmux … list-sessions …>`. Plain POSIX sh, no git. The listing is printed first and its status is
 * the call's; a failure here changes neither.
 *
 * The look: for each of the first 200 lines, up to 32 folders upwards for a `.git`, printed as `:repo:<line>:<folder name>`
 * (no session line starts with ':'), then `:repo-done`. It runs apart from the shell and writes into a pipe that `cat`
 * passes on, because a look at a dead network mount may never return and cannot be killed: after 2 s `cat` is, and ssh is
 * free. One line, and a `!` only before a blank: the login shell that reads this command may be csh, which expands the rest.
 */
export const LIST_REPO_SCRIPT = [
	'o=$("$@"); s=$?;',
	`[ -z "$o" ] || printf '%s\\n' "$o";`,
	'[ "$s" -eq 0 ] || exit "$s";',
	`( ( printf '%s\\n' "$o" | { n=0; while IFS= read -r l && [ "$n" -lt 200 ]; do n=$((n+1));`,
	// name:created:attached:command:path; the path starts at the first ":/" after the third colon
	"r=${l#*:*:*:}; case $r in *:/*) ;; *) continue;; esac; d=/${r#*:/}; k=0;",
	'while [ -n "$d" ] && [ "$k" -lt 32 ]; do',
	`if [ -e "$d/.git" ]; then printf ':repo:%s:%s\\n' "$n" "\${d##*/}"; break; fi;`,
	"d=${d%/*}; k=$((k+1)); done; done;",
	`printf ':repo-done\\n'; } ) 2>/dev/null </dev/null & ) |`,
	// the blanks after `$!` are for csh
	"{ exec 5<&0; cat <&5 & c=$! ;",
	"( sleep 2; kill $c ) >/dev/null 2>&1 </dev/null 5<&- & w=$! ;",
	"wait $c; kill $w; } 2>/dev/null; exit 0",
].join(" ");

/** The repository lines of `LIST_REPO_SCRIPT` taken out of an answer: the listing as tmux gave it, and what was found. */
export function splitRepoLines(stdout: string): {
	/** Without the repository lines. */
	listing: string;
	/** By line of `listing`, from 0. */
	repos: Map<number, string>;
	/** The look went through: a line without a repository has none. */
	done: boolean;
} {
	const listing: string[] = [];
	const repos = new Map<number, string>();
	let done = false;
	for (const line of stdout.split("\n")) {
		if (!line.startsWith(":repo")) {
			listing.push(line);
			continue;
		}
		if (line === ":repo-done") done = true;
		const found = /^:repo:(\d{1,3}):(.+)$/.exec(line);
		if (found) repos.set(Number(found[1]) - 1, found[2] as string);
	}
	return { listing: listing.join("\n"), repos, done };
}
