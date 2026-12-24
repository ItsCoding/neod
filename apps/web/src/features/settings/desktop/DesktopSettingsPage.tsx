import {
	ACCENT_IDS,
	type AccentId,
	type DesktopPrefs,
	WALLPAPER_PRESET_IDS,
	type WallpaperPresetId,
} from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import clsx from "clsx";
import { useRef, useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Empty, Skeleton } from "@/components/ui/empty";
import { Field, Slider, Switch } from "@/components/ui/fields";
import { SectionHead } from "@/components/ui/page-header";
import { RetryButton } from "@/components/ui/retry-button";
import { Segmented } from "@/components/ui/segmented";
import { useToast } from "@/components/ui/toast";
import {
	ACCENT_LABELS,
	accentSwatch,
	presetBackground,
	WALLPAPER_LABELS,
} from "@/features/desktop/appearance";
import { useOpenHref, useOptionalController } from "@/features/desktop/context";
import { resetLayout } from "@/features/desktop/layout-reset";
import { loadPrefs, savePrefs } from "@/features/desktop/prefs";
import { desktopPrefsKey, useDesktopPrefs } from "@/features/desktop/prefs-api";
import {
	encodeWallpaper,
	uploadWallpaper,
	wallpaperUrl,
} from "@/features/desktop/wallpaper";
import {
	DEFAULT_WINDOW_OPTIONS,
	loadWindowOptions,
	saveWindowOptions,
	type WindowOptions,
} from "@/features/desktop/window-options";
import { errorText } from "@/features/settings/format";
import { SettingsHead } from "@/features/settings/SettingsHead";
import { useFeatures } from "@/lib/features";
import { useTheme } from "@/lib/theme";
import { ThemeField } from "../ThemeField";
import { PhoneDockSection } from "./PhoneDockSection";
import "../settings.css";

/**
 * Settings > Appearance & Dock (spec 9.8, 9.10; the address is /settings/appearance, `/settings/desktop` redirects to it): what the owner chose for the Desktop view, kept on the server and shared by every browser.
 * Every control saves at once. In the desktop the shell shows a change as it is made; the default view is also read in the
 * classic UI, which is why the section exists there too. The theme and the phone's dock are here too: with the `desktop`
 * feature off the dock is kept in this browser's mirror only (the server refuses every desktop call then).
 */
export function DesktopSettingsPage() {
	// The server's desktop API refuses every call without the `desktop` feature (and logs it as an error).
	const features = useFeatures();
	const desktopOn = features?.includes("desktop") === true;
	const { prefs, save, saveError, loadError, resetAll, resetting } =
		useDesktopPrefs(desktopOn);
	const controller = useOptionalController();
	const open = useOpenHref();
	const toast = useToast();
	const queryClient = useQueryClient();
	const { theme } = useTheme();
	// Without the feature the dock lives in this browser: the mirror, and the shared cache so the shell sees it at once.
	const [mirror, setMirror] = useState(() => loadPrefs(localStorage));
	const saveMirror = (next: DesktopPrefs) => {
		savePrefs(localStorage, next);
		setMirror(next);
		queryClient.setQueryData(desktopPrefsKey, next);
	};
	const fileInput = useRef<HTMLInputElement | null>(null);
	const [uploading, setUploading] = useState(false);
	const [uploadError, setUploadError] = useState<string | null>(null);
	const [confirmReset, setConfirmReset] = useState(false);
	// The two switches kept in this browser: the desktop around this window hears of a change at once.
	const [windows, setWindows] = useState(() => loadWindowOptions(localStorage));
	const changeWindows = (next: WindowOptions) => {
		setWindows(next);
		if (controller) controller.setOptions(next);
		else saveWindowOptions(localStorage, next);
	};

	const change = (patch: Partial<DesktopPrefs>) => {
		if (prefs) save({ ...prefs, ...patch });
	};

	async function chooseFile(file: File | undefined) {
		if (!file || !prefs) return;
		setUploadError(null);
		setUploading(true);
		try {
			const hash = await uploadWallpaper(await encodeWallpaper(file));
			save({ ...prefs, wallpaper: { kind: "custom", hash } });
		} catch (error) {
			setUploadError(errorText(error));
		} finally {
			setUploading(false);
			if (fileInput.current) fileInput.current.value = "";
		}
	}

	function onResetLayout() {
		resetLayout(controller);
		toast("Window layout reset", {
			kind: "success",
			sub: controller
				? "All windows are closed and the Dock is back to its default."
				: "The desktop starts empty the next time it opens.",
		});
		// The Settings window closed with the rest: bring it back where the owner was.
		if (controller) open("/settings/appearance");
	}

	const header = <SettingsHead current="appearance" />;
	if (features && !desktopOn)
		return (
			<div className="set">
				{header}
				<div className="set-sections">
					<section aria-label="Appearance">
						<SectionHead title="Appearance" />
						<ThemeField />
					</section>
					<PhoneDockSection prefs={mirror} onChange={saveMirror} local />
				</div>
				<Empty
					icon="monitor"
					title="Desktop is switched off"
					text="Add desktop to NEO_FEATURES in /etc/neo/neo.env and restart neod to turn it on."
				/>
			</div>
		);

	return (
		<div className="set">
			{header}
			{loadError ? (
				<Banner
					kind="error"
					title="Could not load the desktop settings"
					action={
						<RetryButton
							onClick={() =>
								void queryClient.invalidateQueries({
									queryKey: desktopPrefsKey,
								})
							}
						/>
					}
				>
					{errorText(loadError)}
				</Banner>
			) : null}
			{saveError ? (
				<Banner kind="error" title="That change was not saved">
					{errorText(saveError)}
				</Banner>
			) : null}
			{!prefs ? (
				loadError ? (
					// The theme is kept in this browser, so it still works while the server's settings do not load.
					<div className="set-sections">
						<section aria-label="Appearance">
							<SectionHead title="Appearance" />
							<ThemeField />
						</section>
					</div>
				) : (
					<Skeleton kind="rows" lines={4} />
				)
			) : (
				<div className="set-sections">
					<section aria-label="Start">
						<SectionHead
							title="Start"
							desc="Which app opens when you open neod without a page address: the Overview, or the app you used last."
						/>
						<Field label="Open at start">
							<Segmented
								label="Open at start"
								value={prefs.startApp}
								onValueChange={(value) =>
									change({ startApp: value as "home" | "last" })
								}
								options={[
									{ value: "home", label: "Overview" },
									{ value: "last", label: "Last app" },
								]}
							/>
						</Field>
					</section>

					<section aria-label="Appearance">
						<SectionHead title="Appearance" />
						<ThemeField />
						<Field label="Accent colour">
							<div
								className="dsk-swatches"
								role="radiogroup"
								aria-label="Accent colour"
							>
								{ACCENT_IDS.map((id: AccentId) => (
									<label
										key={id}
										title={ACCENT_LABELS[id]}
										className={clsx(
											"dsk-swatch",
											prefs.accent === id && "is-on",
										)}
										style={{ background: accentSwatch(id, theme) }}
									>
										<input
											type="radio"
											name="desktop-accent"
											className="sr-only"
											aria-label={ACCENT_LABELS[id]}
											checked={prefs.accent === id}
											onChange={() => change({ accent: id })}
										/>
									</label>
								))}
							</div>
						</Field>
						<Field
							label="Animations"
							help="Reduced keeps the Dock's motion but not the windows'. Your system's reduced-motion setting always wins."
						>
							<Segmented
								label="Animations"
								value={prefs.animations}
								onValueChange={(value) =>
									change({ animations: value as DesktopPrefs["animations"] })
								}
								options={[
									{ value: "full", label: "Full" },
									{ value: "reduced", label: "Reduced" },
									{ value: "off", label: "Off" },
								]}
							/>
						</Field>
						<Field
							label="Wallpaper"
							error={uploadError ?? undefined}
							help="A picture you add is shrunk and re-saved in your browser (this removes its location and camera data), then kept on this machine. It is shown only to you."
						>
							<div
								className="dsk-walls"
								role="radiogroup"
								aria-label="Wallpaper"
							>
								{WALLPAPER_PRESET_IDS.map((id: WallpaperPresetId) => (
									<label
										key={id}
										title={WALLPAPER_LABELS[id]}
										className={clsx(
											"dsk-wall",
											prefs.wallpaper.kind === "preset" &&
												prefs.wallpaper.id === id &&
												"is-on",
										)}
										data-wall={id}
										style={
											id === "neo"
												? undefined
												: { background: presetBackground(id, theme) }
										}
									>
										<input
											type="radio"
											name="desktop-wallpaper"
											className="sr-only"
											aria-label={WALLPAPER_LABELS[id]}
											checked={
												prefs.wallpaper.kind === "preset" &&
												prefs.wallpaper.id === id
											}
											onChange={() =>
												change({ wallpaper: { kind: "preset", id } })
											}
										/>
										<span aria-hidden="true">{WALLPAPER_LABELS[id]}</span>
									</label>
								))}
								{prefs.wallpaper.kind === "custom" ? (
									<label
										title="Your picture"
										className="dsk-wall is-on"
										data-wall="custom"
										style={{
											background: `center / cover no-repeat url("${wallpaperUrl(prefs.wallpaper.hash)}")`,
										}}
									>
										<input
											type="radio"
											name="desktop-wallpaper"
											className="sr-only"
											aria-label="Your picture"
											checked
											readOnly
										/>
										<span aria-hidden="true">Your picture</span>
									</label>
								) : null}
							</div>
							<div className="row g8 dsk-upload">
								<input
									ref={fileInput}
									type="file"
									accept="image/png,image/jpeg,image/webp,image/gif,image/avif"
									hidden
									aria-label="Choose a wallpaper picture"
									data-testid="wallpaper-file"
									onChange={(event) => void chooseFile(event.target.files?.[0])}
								/>
								<Button
									size="sm"
									icon="upload"
									loading={uploading}
									onClick={() => fileInput.current?.click()}
								>
									{prefs.wallpaper.kind === "custom"
										? "Replace picture"
										: "Use my own picture"}
								</Button>
								{prefs.wallpaper.kind === "custom" ? (
									<Button
										size="sm"
										variant="ghost"
										onClick={() =>
											change({ wallpaper: { kind: "preset", id: "neo" } })
										}
									>
										Remove picture
									</Button>
								) : null}
							</div>
						</Field>
					</section>

					<section aria-label="Dock">
						<SectionHead title="Dock" />
						<Field label="Position">
							<Segmented
								label="Dock position"
								value={prefs.dock.position}
								onValueChange={(value) =>
									change({
										dock: {
											...prefs.dock,
											position: value as DesktopPrefs["dock"]["position"],
										},
									})
								}
								options={[
									{ value: "bottom", label: "Bottom" },
									{ value: "left", label: "Left" },
									{ value: "right", label: "Right" },
								]}
							/>
						</Field>
						<Field label="Icon size">
							<Slider
								label="Dock icon size"
								min={32}
								max={96}
								step={2}
								unit="px"
								value={prefs.dock.size}
								onValueChange={(size) =>
									change({ dock: { ...prefs.dock, size } })
								}
							/>
						</Field>
						<Switch
							label="Magnification"
							desc="Icons grow under the pointer. Off when animations are reduced or off."
							checked={prefs.dock.magnification.enabled}
							onChange={(event) =>
								change({
									dock: {
										...prefs.dock,
										magnification: {
											...prefs.dock.magnification,
											enabled: event.target.checked,
										},
									},
								})
							}
						/>
						{prefs.dock.magnification.enabled ? (
							<Field label="Magnified size">
								<Slider
									label="Magnified icon size"
									min={48}
									max={128}
									step={2}
									unit="px"
									value={prefs.dock.magnification.size}
									onValueChange={(size) =>
										change({
											dock: {
												...prefs.dock,
												magnification: { ...prefs.dock.magnification, size },
											},
										})
									}
								/>
							</Field>
						) : null}
						<Switch
							label="Hide the Dock automatically"
							desc="It slides away and comes back when the pointer touches its edge."
							checked={prefs.dock.autoHide}
							onChange={(event) =>
								change({
									dock: { ...prefs.dock, autoHide: event.target.checked },
								})
							}
						/>
					</section>

					<PhoneDockSection
						prefs={prefs}
						onChange={(next) => save(next)}
						local={false}
					/>

					<section aria-label="Windows">
						<SectionHead title="Windows" />
						<Switch
							label="Snap windows"
							desc="Drag to an edge or a corner. The layouts on the green button and the keys always work."
							checked={prefs.snapping.enabled}
							onChange={(event) =>
								change({
									snapping: {
										...prefs.snapping,
										enabled: event.target.checked,
									},
								})
							}
						/>
						<Switch
							label="Show layouts while dragging"
							desc="The small bar at the top of the screen. Kept in this browser."
							disabled={!prefs.snapping.enabled}
							checked={windows.bar}
							onChange={(event) =>
								changeWindows({ ...windows, bar: event.target.checked })
							}
						/>
						<Switch
							label="Offer other windows for the free places"
							desc="After placing one window. Kept in this browser."
							disabled={!prefs.snapping.enabled}
							checked={windows.offer}
							onChange={(event) =>
								changeWindows({ ...windows, offer: event.target.checked })
							}
						/>
					</section>

					<section aria-label="Reset">
						<SectionHead
							title="Reset"
							desc="Reset layout forgets where windows were on this browser. Reset desktop sets every choice above back to its default and deletes your wallpaper picture."
						/>
						<div className="row g8">
							<Button size="sm" onClick={onResetLayout}>
								Reset layout
							</Button>
							<Button
								size="sm"
								variant="danger"
								loading={resetting}
								onClick={() => setConfirmReset(true)}
							>
								Reset desktop
							</Button>
						</div>
					</section>
				</div>
			)}
			<ConfirmDialog
				open={confirmReset}
				onOpenChange={setConfirmReset}
				title="Reset the desktop?"
				message="Dock, wallpaper, accent, animations, snapping and the default view go back to their defaults. Your own wallpaper picture is deleted. Windows stay as they are."
				confirmLabel="Reset desktop"
				danger
				onConfirm={() => {
					changeWindows(DEFAULT_WINDOW_OPTIONS);
					return resetAll();
				}}
			/>
		</div>
	);
}
