import type { DesktopPrefs } from "@neo/shared";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Field, Select } from "@/components/ui/fields";
import { SectionHead } from "@/components/ui/page-header";
import { BUILTIN_APPS } from "@/features/desktop/builtin-apps";
import { findApp } from "@/features/desktop/registry";
import {
	defaultPhoneSlots,
	PHONE_DOCK_MAX_SLOTS,
	PHONE_DOCK_MIN_SLOTS,
	resolveSlots,
} from "@/features/native/phone-dock-model";

/** The name of a pinned app: a built-in app by its title, anything else by what follows the prefix of its ref. */
function nameOf(ref: string): string {
	if (ref.startsWith("builtin:")) {
		const id = ref.slice("builtin:".length);
		return findApp(BUILTIN_APPS, id)?.title ?? id;
	}
	return ref.slice(ref.indexOf(":") + 1);
}

const SLOT_COUNTS = Array.from(
	{ length: PHONE_DOCK_MAX_SLOTS - PHONE_DOCK_MIN_SLOTS + 1 },
	(_, i) => PHONE_DOCK_MIN_SLOTS + i,
);

/**
 * Settings > Appearance & Dock, the phone's Dock (native UI spec 7.7, 9.10): how many app slots it has beside All apps and
 * which apps are pinned. At most "slots - 1" apps can be pinned, so one slot always follows the recent apps. Lowering the
 * count below the pins keeps the extra pins stored (they show again with more slots) and says which ones wait.
 * `local`: the desktop feature is off, so the choice is kept in this browser only.
 */
export function PhoneDockSection({
	prefs,
	onChange,
	local,
}: {
	prefs: DesktopPrefs;
	onChange: (next: DesktopPrefs) => void;
	local: boolean;
}) {
	const { pins, slots } = prefs.phoneDock;
	// "On this device": a phone's screen is the width of its dock; elsewhere it is the window's.
	const autoCount = defaultPhoneSlots(window.innerWidth);
	const slotCount = resolveSlots(slots, window.innerWidth);
	const limit = slotCount - 1;
	const shown = pins.slice(0, limit);
	const hidden = pins.slice(limit);
	const set = (phoneDock: DesktopPrefs["phoneDock"]) =>
		onChange({ ...prefs, phoneDock });
	const pinRows = (refs: string[]) => (
		<ul className="set-pins">
			{refs.map((ref) => (
				<li key={ref}>
					<span>{nameOf(ref)}</span>
					<Button
						size="sm"
						variant="ghost"
						aria-label={`Unpin ${nameOf(ref)}`}
						onClick={() => set({ pins: pins.filter((p) => p !== ref), slots })}
					>
						Unpin
					</Button>
				</li>
			))}
		</ul>
	);

	return (
		<section aria-label="Phone dock">
			<SectionHead
				title="Phone dock"
				desc="The apps in the dock at the bottom of the phone, beside All apps."
			/>
			{local ? (
				<Banner kind="info" title="Saved on this device only">
					The desktop is not on for this host, so the dock settings stay in this
					browser.
				</Banner>
			) : null}
			<Field
				label="Dock slots"
				htmlFor="phone-dock-slots"
				help="Auto fits as many as the screen is wide: four on a phone held upright."
			>
				<Select
					id="phone-dock-slots"
					value={String(slots)}
					onChange={(event) => {
						const value = event.target.value;
						set({ pins, slots: value === "auto" ? "auto" : Number(value) });
					}}
					options={[
						{ value: "auto", label: `Auto (${autoCount})` },
						...SLOT_COUNTS.map((n) => ({ value: String(n), label: String(n) })),
					]}
				/>
			</Field>
			<Field label="Pinned apps">
				{shown.length === 0 ? (
					<p className="muted">No apps are pinned.</p>
				) : (
					pinRows(shown)
				)}
				<p className="help">
					At most {limit} apps can be pinned. The other slots follow your recent
					apps.
				</p>
				{hidden.length > 0 ? (
					<>
						<p className="help">
							Hidden at {slotCount} slots: {hidden.map(nameOf).join(", ")}. They
							stay pinned and show again with more slots.
						</p>
						{pinRows(hidden)}
					</>
				) : null}
			</Field>
		</section>
	);
}
