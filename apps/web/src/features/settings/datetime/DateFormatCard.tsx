import type { DesktopPrefs, Regional } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/empty";
import { Field } from "@/components/ui/fields";
import { SectionHead } from "@/components/ui/page-header";
import { Segmented } from "@/components/ui/segmented";
import { loadPrefs, savePrefs } from "@/features/desktop/prefs";
import {
	desktopPrefsKey,
	keepRegional,
	useDesktopPrefs,
} from "@/features/desktop/prefs-api";
import { useFeatures } from "@/lib/features";
import { formatDateTime, isZone, setRegional } from "@/lib/format";
import { errorText } from "../format";

const DATES: { value: Regional["date"]; label: string }[] = [
	{ value: "auto", label: "Automatic" },
	{ value: "dmy", label: "14 Dec 2026" },
	{ value: "mdy", label: "Dec 14, 2026" },
	{ value: "iso", label: "2026-12-14" },
];
const TIMES: { value: Regional["time"]; label: string }[] = [
	{ value: "auto", label: "Automatic" },
	{ value: "24h", label: "24-hour" },
	{ value: "12h", label: "12-hour" },
];

/**
 * How dates and times are written. One of the owner's preferences (`desktop.prefs`), so it holds on every device they sign
 * in on; where the desktop is off the server has none, and this browser keeps it. What is drawn from now on has the new
 * form; a window that does not draw again keeps the old one, so a reload is offered and never made by itself: it could
 * take typed text with it.
 */
export function DateFormatCard({
	now,
	zone,
	reload = () => window.location.reload(),
}: {
	/** The moment of the preview, the server's where it is known. */
	now: number;
	/** The server's zone, or the browser's while it is not known. */
	zone?: string;
	reload?: () => void;
}) {
	const queryClient = useQueryClient();
	const features = useFeatures();
	const desktopOn = features?.includes("desktop") === true;
	const local = features !== undefined && !desktopOn;
	const { prefs, save, saveError, loadError } = useDesktopPrefs(desktopOn);
	const [mirror, setMirror] = useState(() => loadPrefs(localStorage));
	const [changed, setChanged] = useState(false);
	const [storing, setStoring] = useState(false);
	const [error, setError] = useState<string>();
	const shown: DesktopPrefs | undefined = local ? mirror : prefs;

	const change = (patch: Partial<Regional>) => {
		if (!shown) return;
		const next = { ...shown, regional: { ...shown.regional, ...patch } };
		setError(undefined);
		setChanged(true);
		if (!local) return save(next);
		setRegional(next.regional);
		savePrefs(localStorage, next);
		setMirror(next);
		queryClient.setQueryData(desktopPrefsKey, next);
	};

	const storeAndReload = async () => {
		if (!shown) return;
		setStoring(true);
		try {
			// a save may still wait for its turn: the reload would drop it
			if (!local) await keepRegional(shown.regional);
			reload();
		} catch (cause) {
			setError(errorText(cause));
		} finally {
			setStoring(false);
		}
	};

	const failed = error ?? (saveError ? errorText(saveError) : undefined);
	return (
		<section aria-label="Date format">
			<SectionHead
				title="Date format"
				desc={
					local
						? "How neod writes dates and times in this browser."
						: "How neod writes dates and times, on every device you sign in on."
				}
			/>
			{!shown ? (
				loadError ? (
					<Banner kind="error" title="Could not load your preferences">
						{errorText(loadError)}
					</Banner>
				) : (
					<Skeleton kind="rows" lines={3} />
				)
			) : (
				<div className="card card-b dt-form">
					<Field label="Date">
						<Segmented
							label="Date"
							value={shown.regional.date}
							onValueChange={(date) =>
								change({ date: date as Regional["date"] })
							}
							options={DATES}
						/>
					</Field>
					<Field label="Time">
						<Segmented
							label="Time"
							value={shown.regional.time}
							onValueChange={(time) =>
								change({ time: time as Regional["time"] })
							}
							options={TIMES}
						/>
					</Field>
					<div className="dt-preview">
						<span className="dim">Preview</span>
						<b className="mono">
							{formatDateTime(now, !zone || isZone(zone) ? zone : "UTC")}
						</b>
					</div>
					{failed ? (
						<Banner kind="error" title="That change was not saved">
							{failed}
						</Banner>
					) : null}
					{changed ? (
						<div className="dt-reload">
							<span>
								Windows that are already open may keep the old form until they
								next change.
							</span>
							<Button
								size="sm"
								icon="refresh"
								loading={storing}
								onClick={() => void storeAndReload()}
							>
								Reload now
							</Button>
						</div>
					) : null}
					<p className="set-note">
						{local ? "Kept in this browser only. " : ""}Automatic follows this
						browser. Files, logs, names and what neod sends elsewhere keep their
						own form.
					</p>
				</div>
			)}
		</section>
	);
}
