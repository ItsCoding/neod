/**
 * neo's copy behaviour in tmux, and the other settings a running tmux server must get. Each entry is one line of
 * `install/tmux.conf` (a test keeps the two in step) and is also run on servers that are already up.
 *
 * What a copy must be: exactly what is marked, both ends included, no newline at the end. tmux alone does not give that
 * (`window_copy_get_selection` in tmux's window-copy.c): `mode-keys emacs` drops the bottom right character, `vi` keeps it
 * but also keeps the newline when the selection ends past the end of a line. So:
 *
 * - copy mode is entered with `mode-keys vi`, which the mode remembers for its highlight (the cell under the mouse is
 *   marked), and the option is put back at once, so the keys stay the ones of before;
 * - the copy is made with `vi` too and goes through a shell (`$(cat)` drops newlines at the end) to
 *   `tmux load-buffer -w`, which fills tmux's buffer and sends the OSC 52 to the client that copied;
 * - an end of the selection on the right half of a wide character is moved to its start, or the copy would leave it out:
 *   both ends when the drag is over (`User990`). Every `send -X` of a mouse binding first jumps to the pointer
 *   (`window_copy_command`), so these moves run behind a user key, whose binding has no mouse event.
 *
 * All of it needs tmux 3.2; an older one keeps its own bindings. What tmux cannot show: an end of the selection does not
 * highlight a wide character when it is on its right half. Moving it earlier would need `set-mark`, which paints the line
 * red for as long as the mode lives, so it is only used when the copy leaves the mode at once.
 */

/** Only on tmux 3.2 and newer. The command is in single quotes, so it has none of its own. */
const since32 = (command: string) =>
	`if -F '#{>=:#{version},3.2}' '${command}'`;
const bind = (key: string, body: string) => since32(`bind ${key} { ${body} }`);

/**
 * Runs `commands` with `mode-keys vi`, then gives the window back what it had: nothing of its own, or `emacs` of its own
 * where the global option says `vi`.
 */
const asVi = (commands: string) =>
	[
		'set -pF @neo_keys "#{mode-keys}"',
		'if -F "#{==:#{@neo_keys},emacs}" "set -w mode-keys vi"',
		commands,
		'if -F "#{==:#{@neo_keys},emacs}" "set -uw mode-keys"',
		'if -F "#{!=:#{mode-keys},#{@neo_keys}}" "set -w mode-keys emacs"',
	].join(" ; ");

const COPY = asVi(
	'send -X pipe-and-cancel "#{@neo_copy} -t #{q:client_name} -"',
);

/** The end of the selection under the cursor goes to the start of its wide character; anywhere else it stays. */
const SNAP = [
	'set -pF @neo_x "#{copy_cursor_x}"',
	'set -pF @neo_y "#{copy_cursor_y}"',
	"send -X set-mark",
	"send -X cursor-left",
	"send -X cursor-right",
	// left and right again ends one cell to the left only from the right half of a wide character
	'if -F "#{?#{&&:#{==:#{copy_cursor_y},#{@neo_y}},#{==:#{e|+:#{copy_cursor_x},1},#{@neo_x}}},0,1}" "send -X jump-to-mark"',
].join(" ; ");

/** A click in a pane that is in no mode and whose program does not ask for the mouse; otherwise it is passed on. */
const unlessTaken = (commands: string) =>
	`if -F "#{||:#{pane_in_mode},#{mouse_any_flag}}" { send -M } { ${commands} }`;

/**
 * The copy of a double or triple click comes after a delay, and only while the pane is still in the mode: once it was left
 * (another client, a tmux command), `send -X` fails and tmux drops the rest, the restore of `mode-keys` with it.
 */
const IN_COPY_MODE =
	"#{||:#{==:#{pane_mode},copy-mode},#{==:#{pane_mode},view-mode}}";
const clicked = (select: string) =>
	`${select} ; run -d0.3 ; if -F "${IN_COPY_MODE}" { ${COPY} }`;

/** What both copy mode tables get: `copy-mode` is used with `mode-keys emacs`, `copy-mode-vi` with `vi`. */
const inTable = (table: string) => [
	// the user key first: a chain of settings that stops in between must not leave drags that copy nothing
	bind(
		`-T ${table} User990`,
		`${SNAP} ; send -X other-end ; ${SNAP} ; ${COPY}`,
	),
	bind(`-T ${table} MouseDragEnd1Pane`, "send-keys User990"),
	bind(
		`-T ${table} DoubleClick1Pane`,
		`select-pane ; ${clicked(asVi("send -X select-word"))}`,
	),
	bind(
		`-T ${table} TripleClick1Pane`,
		`select-pane ; ${clicked("send -X select-line")}`,
	),
];

export const TMUX_LIVE_SETTINGS: readonly string[] = [
	// tmux passes its own copies (`set-buffer -w`, `load-buffer -w -`) on to the terminal as OSC 52, which is how a copy
	// in the browser terminal reaches neo's clipboard history. Not `on`: with `on` tmux also answers an OSC 52 read query
	// from any program in the pane with its top paste buffer (checked on tmux 3.5a), and a query must never be answered.
	// It is tmux's default; setting it explicitly also undoes an `on` set by hand. The outer TERM is xterm-256color, whose
	// built-in terminal-features already include `clipboard`.
	"set -g set-clipboard external",
	`set -g @neo_copy 'printf %s "$(cat)" | tmux load-buffer -w'`,
	bind("-n MouseDrag1Pane", unlessTaken(asVi("copy-mode -M"))),
	bind("-n WheelUpPane", unlessTaken(asVi("copy-mode -e"))),
	bind('-N "Enter copy mode" [', asVi("copy-mode")),
	bind('-N "Enter copy mode and scroll up" PPage', asVi("copy-mode -u")),
	bind(
		"-n DoubleClick1Pane",
		`select-pane -t= ; ${unlessTaken(clicked(asVi("copy-mode -H ; send -X select-word")))}`,
	),
	bind(
		"-n TripleClick1Pane",
		`select-pane -t= ; ${unlessTaken(clicked("copy-mode -H ; send -X select-line"))}`,
	),
	...inTable("copy-mode"),
	...inTable("copy-mode-vi"),
	// the keyboard copies what is marked too
	bind("-T copy-mode M-w", COPY),
	bind("-T copy-mode C-w", COPY),
];
