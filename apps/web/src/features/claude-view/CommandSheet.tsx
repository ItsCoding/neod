import type { CommandView } from "@neo/server";

/**
 * The commands Claude Code reports for the session, filtered by what was typed after the slash. A command neo does not allow
 * is shown greyed and cannot be picked: the owner adds it in Settings.
 */
export function CommandSheet({
	prefix,
	commands,
	onPick,
}: {
	/** What follows the slash so far. */
	prefix: string;
	commands: readonly CommandView[];
	onPick(name: string): void;
}) {
	const wanted = prefix.toLowerCase();
	const shown = commands
		.filter((command) => command.name.toLowerCase().startsWith(wanted))
		.slice(0, 40);
	return (
		<div className="cv-sheet scroll-thin" role="listbox" aria-label="Commands">
			{shown.length === 0 ? (
				<div className="cv-sheet-empty">
					{commands.length === 0
						? "Claude has not reported its commands yet."
						: "No command starts like that."}
				</div>
			) : (
				shown.map((command) => (
					<button
						type="button"
						role="option"
						aria-selected={false}
						key={command.name}
						className={`cv-sheet-row${command.allowed ? "" : " is-off"}`}
						aria-disabled={!command.allowed}
						onClick={() => {
							if (command.allowed) onPick(command.name);
						}}
					>
						<span className="cv-sheet-name">/{command.name}</span>
						<span className="cv-sheet-desc">{command.description}</span>
						{command.allowed ? null : (
							<span className="cv-sheet-note">
								{command.panel
									? "Opens a panel in the terminal. Run it there."
									: "Allow in Settings"}
							</span>
						)}
					</button>
				))
			)}
		</div>
	);
}
