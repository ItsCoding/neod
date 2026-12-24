import { Kbd } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { BUILTIN_APPS } from "./builtin-apps";
import { detectPlatform, GO_KEYS } from "./keyboard";
import { chordKeys, modifiers, modKeys } from "./shortcut-labels";

const titleOf = (id: string) =>
	BUILTIN_APPS.find((app) => app.id === id)?.title ?? id;

/**
 * The desktop shortcut list (spec 3.4 and 9.10): only these chords are taken from the keyboard. `apps` are the ids of the apps
 * the host has: "G" then a letter goes to each of them (all of them when not given). The "Go to" rows and their letters come
 * from the registry (`goKey`), the modifiers from `shortcut-labels` (P-48).
 */
export function desktopShortcuts(
	platform = detectPlatform(),
	apps?: readonly string[],
): [string, string[]][] {
	const { alt } = modifiers(platform);
	const chord = (key: string) => chordKeys(key, platform);
	const goTo = Object.entries(GO_KEYS)
		.filter(([, app]) => apps === undefined || apps.includes(app))
		.map(([letter, app]): [string, string[]] => [
			`Go to ${titleOf(app)}`,
			["G", letter.toUpperCase()],
		]);
	return [
		["Launcher", modKeys("K", platform)],
		["Launcher (alternative)", ["/"]],
		...goTo,
		["Close window", chord("W")],
		["Minimize window", chord("M")],
		["Maximize or restore", chord("↑")],
		["Left half", chord("←")],
		["Right half", chord("→")],
		["Layouts for the front window", chord("S")],
		["Previous desktop", [alt, "←"]],
		["Next desktop", [alt, "→"]],
		["All desktops", [alt, "↑"]],
		["Close all desktops view", [alt, "↓"]],
		["Next window", [alt, "`"]],
		["Previous window", chord("`")],
		["Focus Dock item 1 to 9", chord("1…9")],
		["App Drawer", chord("A")],
		["Window menu (move, resize)", [alt, "Space"]],
		["Keyboard shortcuts", ["?"]],
		["Release a captured keyboard", ["Ctrl", "Alt"]],
	];
}

export function ShortcutsDialog({
	open,
	onOpenChange,
	apps,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** The ids of the apps this host has: only their "Go to" chords are listed. */
	apps?: readonly string[];
}) {
	return (
		<Dialog
			open={open}
			onOpenChange={onOpenChange}
			title="Keyboard shortcuts"
			subtitle={`All other keys go to the focused window, so a terminal or console receives them unchanged. In a text field or a terminal, ${modifiers().alt} with the arrows jumps by word there. Keys typed into an embedded app never reach the desktop; click the menu bar or the Dock to get them back.`}
			icon="keyboard"
			size="sm"
			footer={
				<Button variant="primary" onClick={() => onOpenChange(false)}>
					Done
				</Button>
			}
		>
			<div className="col">
				{desktopShortcuts(undefined, apps).map(([label, keys]) => (
					<div
						key={label}
						className="flex min-h-9 items-center justify-between border-b border-line"
					>
						<span className="muted">{label}</span>
						<span className="row g4">
							<Kbd keys={[...keys]} />
						</span>
					</div>
				))}
			</div>
		</Dialog>
	);
}
