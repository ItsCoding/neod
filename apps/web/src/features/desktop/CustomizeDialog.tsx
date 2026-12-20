import type { DesktopPrefs, OpenIn } from "@neo/shared";
import clsx from "clsx";
import { memo, useState } from "react";
import { ICON_NAMES, Icon, type IconName } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Checkbox, Field, Input, Select } from "@/components/ui/fields";
import type { RegistryEntry } from "./app-registry";
import { LIMITS, setOverride } from "./placement";

/** The grid of icons the owner can pick from (the built-in set; an app's own icon is the "Use the app's own icon" box). */
export const IconPicker = memo(function IconPicker({
	value,
	onChange,
}: {
	value: IconName;
	onChange: (name: IconName) => void;
}) {
	return (
		<fieldset className="ap-icons scroll-thin" aria-label="Icon">
			{ICON_NAMES.map((name) => (
				<button
					key={name}
					type="button"
					className={clsx("ap-icon", name === value && "is-on")}
					aria-label={name}
					aria-pressed={name === value}
					title={name}
					onClick={() => onChange(name)}
				>
					<Icon name={name} />
				</button>
			))}
		</fieldset>
	);
});

/**
 * "Open in: Desktop window | Browser tab" of an app of the gateway (milestone AI). An app that reads `window.top` (a NAS
 * panel, say) cannot run inside a frame; in a tab it runs at its own address.
 */
export function OpenInField({
	value,
	onChange,
}: {
	value: OpenIn;
	onChange: (next: OpenIn) => void;
}) {
	return (
		<Field
			label="Open in"
			htmlFor="ap-openin"
			help="Some apps cannot run inside a frame of the desktop. A browser tab runs them at their own address."
		>
			<Select
				id="ap-openin"
				value={value}
				options={[
					{ value: "window", label: "Desktop window" },
					{ value: "tab", label: "Browser tab" },
				]}
				onChange={(event) =>
					onChange(event.target.value === "tab" ? "tab" : "window")
				}
			/>
		</Field>
	);
}

/**
 * "Rename or change icon" for everything the owner did not create (spec 9.4): the choice is stored as an override of the
 * app's ref in the preferences, so the detected app itself is never touched. An empty name or the original icon is "back to
 * the default".
 */
export function CustomizeDialog({
	entry,
	prefs,
	onPrefs,
	onClose,
}: {
	entry: RegistryEntry;
	prefs: DesktopPrefs;
	onPrefs: (next: DesktopPrefs) => void;
	onClose: () => void;
}) {
	const [title, setTitle] = useState(entry.title);
	const [icon, setIcon] = useState<IconName>(entry.icon);
	// An app that has an icon of its own shows it unless the owner picked a built-in one (milestone AI).
	const [own, setOwn] = useState(
		prefs.overrides[entry.ref]?.icon?.kind !== "builtin",
	);
	const offersOwn = entry.hasOwnIcon === true;
	// Only an app of the gateway can run in a window; links already open in a tab.
	const offersOpenIn = entry.kind === "service";
	const [openIn, setOpenIn] = useState<OpenIn>(
		prefs.overrides[entry.ref]?.openIn ?? "window",
	);
	const save = () => {
		const name = title.trim();
		onPrefs(
			setOverride(prefs, entry.ref, {
				title: name === "" || name === entry.baseTitle ? undefined : name,
				...(offersOpenIn
					? { openIn: openIn === "tab" ? ("tab" as const) : undefined }
					: {}),
				// With an icon of its own to choose, a built-in icon is an explicit choice even when it is the usual one.
				icon:
					offersOwn && own
						? undefined
						: !offersOwn && icon === entry.baseIcon
							? undefined
							: { kind: "builtin", name: icon },
			}),
		);
		onClose();
	};
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title={`Customize ${entry.baseTitle}`}
			size="md"
			footer={
				<>
					<Button
						onClick={() => {
							setTitle(entry.baseTitle);
							setIcon(entry.baseIcon);
							setOwn(true);
							setOpenIn("window");
						}}
					>
						Use the default
					</Button>
					<Button variant="primary" onClick={save}>
						Save
					</Button>
				</>
			}
		>
			<Field label="Name" htmlFor="ap-rename">
				<Input
					id="ap-rename"
					value={title}
					maxLength={LIMITS.appTitle}
					onChange={(event) => setTitle(event.target.value)}
					onKeyDown={(event) => {
						if (event.key === "Enter") save();
					}}
				/>
			</Field>
			<Field label="Icon">
				{offersOwn ? (
					<Checkbox
						label="Use the app's own icon"
						desc="The icon the app itself shows in a browser tab."
						checked={own}
						onChange={(event) => setOwn(event.target.checked)}
					/>
				) : null}
				{offersOwn && own ? null : (
					<IconPicker value={icon} onChange={setIcon} />
				)}
			</Field>
			{offersOpenIn ? (
				<OpenInField value={openIn} onChange={setOpenIn} />
			) : null}
		</Dialog>
	);
}
