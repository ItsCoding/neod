import clsx from "clsx";
import { Icon } from "@/components/icons";
import { Kebab, type MenuItem } from "@/components/ui/menu";
import type { ScreenAction } from "./ScreenChrome";

/** The navigation bar shows this many actions as icons; the rest go under "More". */
export const NAV_BAR_ACTIONS = 3;

/**
 * The word beside the icon of the main action: "New machine" is "New" (the page's title says what), "Add share" is "Add";
 * a single word stays as it is.
 */
export function shortLabel(label: string): string {
	const [first = label] = label.split(" ");
	return /^(New|Add|Create|Upload|Import|Deploy)$/.test(first) ? first : label;
}

export type NavBarProps = {
	/** The title of the parent screen; null on a root, which has no back. */
	backLabel: string | null;
	onBack(): void;
	title: string;
	/** The centred title is shown: always on a detail screen, on a root once its large title has scrolled away. */
	titleVisible: boolean;
	actions: readonly ScreenAction[];
	onAction(action: ScreenAction): void;
};

/**
 * The phone's navigation bar (native UI spec 6), under the status bar: back to the parent with its name, a centred title,
 * up to three icon actions and the rest in a "More" action sheet.
 */
export function NavBar({
	backLabel,
	onBack,
	title,
	titleVisible,
	actions,
	onAction,
}: NavBarProps) {
	const overflow = actions.length > NAV_BAR_ACTIONS;
	const shown = overflow ? actions.slice(0, NAV_BAR_ACTIONS) : actions;
	const more: MenuItem[] = overflow
		? actions.slice(NAV_BAR_ACTIONS).map((action) => ({
				label: action.label,
				icon: action.icon,
				disabled: action.disabled,
				onSelect: () => onAction(action),
			}))
		: [];
	return (
		<header className="nx-nav">
			<div className="nx-nav-l">
				{backLabel !== null ? (
					<button
						type="button"
						className="nx-nav-back"
						aria-label={`Back to ${backLabel}`}
						onClick={onBack}
					>
						<Icon name="chevron-left" />
						<span>{backLabel}</span>
					</button>
				) : null}
			</div>
			<span
				className="nx-nav-t"
				data-shown={titleVisible}
				aria-hidden={!titleVisible}
			>
				{title}
			</span>
			<div className="nx-nav-r">
				{shown.map((action) => (
					<button
						key={action.id}
						type="button"
						className={clsx(
							"nx-nav-act",
							action.primary && "labelled",
							action.count !== undefined && "counted",
						)}
						data-primary={action.primary ? "" : undefined}
						aria-label={action.label}
						title={action.label}
						disabled={action.disabled}
						onClick={() => onAction(action)}
					>
						<Icon name={action.icon ?? "more-horizontal"} />
						{action.count !== undefined ? <b>{action.count}</b> : null}
						{/* the main action says what it does; the others have their name as a tooltip and for screen readers */}
						{action.primary ? (
							<span className="nx-nav-act-l">{shortLabel(action.label)}</span>
						) : null}
					</button>
				))}
				{overflow ? <Kebab horizontal label="More" items={more} /> : null}
			</div>
		</header>
	);
}
