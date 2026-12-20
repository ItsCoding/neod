import { Icon, type IconName } from "@/components/icons";
import { type ThemeChoice, useTheme } from "@/lib/theme";

const CHOICES: { id: ThemeChoice; label: string; icon: IconName }[] = [
	{ id: "auto", label: "Auto", icon: "monitor" },
	{ id: "light", label: "Light", icon: "sun" },
	{ id: "dark", label: "Dark", icon: "moon" },
];

/**
 * The account rows under the groups of All apps (P-97): the theme, About neo, and Log out with its icon and the destructive
 * colour (it used to be a bare blue link). The desktop has the same three in its account menu.
 */
export function AccountSection({
	onAbout,
	onLogout,
}: {
	onAbout(): void;
	/** Absent when the host has no sign-in to leave. */
	onLogout?: (() => void) | undefined;
}) {
	const { choice, setChoice } = useTheme();
	return (
		<section className="nx-lib-g nx-lib-account" aria-label="Account">
			<h3>Account</h3>
			<div className="nx-acct">
				<div className="nx-acct-row">
					<Icon name="sun" />
					<span className="nx-acct-t">Theme</span>
					{/* biome-ignore lint/a11y/useSemanticElements: a span group avoids fieldset's default styling */}
					<span className="nx-acct-seg" role="group" aria-label="Theme">
						{CHOICES.map(({ id, label, icon }) => (
							<button
								key={id}
								type="button"
								aria-label={label}
								aria-pressed={choice === id}
								onClick={() => setChoice(id)}
							>
								<Icon name={icon} />
								<span>{label}</span>
							</button>
						))}
					</span>
				</div>
				<button type="button" className="nx-acct-row" onClick={onAbout}>
					<Icon name="info" />
					<span className="nx-acct-t">About neod</span>
					<Icon name="chevron-right" />
				</button>
				{onLogout ? (
					<button
						type="button"
						className="nx-acct-row is-danger"
						onClick={onLogout}
					>
						<Icon name="log-out" />
						<span className="nx-acct-t">Log out</span>
					</button>
				) : null}
			</div>
		</section>
	);
}
