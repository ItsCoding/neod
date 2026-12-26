import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { ChangedMeanwhile } from "@/components/ui/changed-meanwhile";
import { Skeleton } from "@/components/ui/empty";
import { Field, Input, Select } from "@/components/ui/fields";
import { FormFooter } from "@/components/ui/form-footer";
import { SectionHead } from "@/components/ui/page-header";
import { RetryButton } from "@/components/ui/retry-button";
import { useToast } from "@/components/ui/toast";
import { useMounts } from "@/features/disk/storage/queries";
import { errorText as libErrorText } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { useMovedOn } from "@/lib/use-following";

export const APPS_SETTINGS_KEY = ["apps", "settings"] as const;

/** The most days the server accepts (`OffloadSettings.days`); 0 is never. */
const MAX_DAYS = 365;
const OFF = "";

const errorText = (error: unknown) => libErrorText(error, "That did not work.");

/** The typed days as a whole number from 0 to 365, or the reason it is not. */
export function parseDays(
	text: string,
): { ok: true; value: number } | { ok: false; reason: string } {
	const trimmed = text.trim();
	if (!/^\d+$/.test(trimmed))
		return { ok: false, reason: "Type a whole number of days." };
	const value = Number(trimmed);
	if (value > MAX_DAYS)
		return { ok: false, reason: `Choose between 0 and ${MAX_DAYS} days.` };
	return { ok: true, value };
}

/**
 * Settings > Docker > Apps (the app builder): the folder new apps are made in, and when an app that nobody has used for some days is
 * moved to a NAS share (its files only: the released app keeps running and its image stays). Every change is audited.
 */
export function AppsSettings() {
	const queryClient = useQueryClient();
	const toast = useToast();
	const query = useQuery({
		queryKey: APPS_SETTINGS_KEY,
		queryFn: () => trpcClient.apps.settings.get.query(),
	});
	const mounts = useMounts();
	const [folder, setFolder] = useState<string>();
	const [share, setShare] = useState<string>();
	const [days, setDays] = useState<string>();
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string>();
	const moved = useMovedOn(
		query.data && [
			query.data.root,
			query.data.offload.share,
			query.data.offload.days,
		],
		folder !== undefined || share !== undefined || days !== undefined,
	);
	const letGo = () => {
		setFolder(undefined);
		setShare(undefined);
		setDays(undefined);
		setError(undefined);
	};

	if (query.isPending)
		return (
			<section aria-label="Apps">
				<SectionHead title="Apps" />
				<Skeleton kind="rows" lines={3} />
			</section>
		);
	if (query.isLoadingError)
		return (
			<section aria-label="Apps">
				<SectionHead title="Apps" />
				<Banner
					kind="error"
					title="Could not read the apps settings"
					action={<RetryButton onClick={() => void query.refetch()} />}
				>
					{errorText(query.error)}
				</Banner>
			</section>
		);

	const stored = query.data;
	const folderText = folder ?? stored.root ?? "";
	const shareValue = share ?? stored.offload.share ?? OFF;
	const daysText = days ?? String(stored.offload.days);
	const parsedDays = parseDays(daysText);
	const names = [
		...new Set([
			...(mounts.data?.map((mount) => mount.spec.name) ?? []),
			// A share that was set and is no longer a share stays visible, so the page does not silently turn it off.
			...(stored.offload.share ? [stored.offload.share] : []),
		]),
	].sort();
	const nextRoot = folderText.trim() === "" ? null : folderText.trim();
	const nextShare = shareValue === OFF ? null : shareValue;
	/** How many of the three fields differ from what is saved (what the footer counts). */
	const dirtyCount = [
		nextRoot !== stored.root,
		nextShare !== stored.offload.share,
		daysText.trim() !== String(stored.offload.days),
	].filter(Boolean).length;

	const save = async () => {
		if (!parsedDays.ok) return;
		setSaving(true);
		setError(undefined);
		try {
			const saved = await trpcClient.apps.settings.set.mutate({
				root: nextRoot,
				offload: { share: nextShare, days: parsedDays.value },
			});
			queryClient.setQueryData(APPS_SETTINGS_KEY, saved);
			setFolder((now) => (now === folder ? undefined : now));
			setShare((now) => (now === share ? undefined : now));
			setDays((now) => (now === days ? undefined : now));
			moved.saved([saved.root, saved.offload.share, saved.offload.days]);
			toast("Apps settings saved", { kind: "success" });
		} catch (cause) {
			setError(errorText(cause));
		} finally {
			setSaving(false);
		}
	};

	return (
		<section aria-label="Apps">
			<SectionHead
				title="Apps"
				desc="Apps the Assistant builds from a template. Their sources are in their own folder; an app nobody used for some days can be moved to a NAS share."
			/>
			<div className="card card-b">
				<Field
					label="App folder"
					htmlFor="apps-root"
					help="Where the sources of new apps are made: a folder below the Stacks folder, on this machine's own disk (a NAS share is not allowed here; it is only where idle apps are offloaded to). Empty is the default place. Apps that exist stay where they are."
				>
					<Input
						id="apps-root"
						mono
						autoComplete="off"
						placeholder="Default: below the Stacks folder"
						value={folderText}
						onChange={(event) => setFolder(event.target.value)}
					/>
				</Field>
				<Field
					label="Offload idle apps to"
					htmlFor="apps-share"
					help="The files of an idle app go to this share as one archive and come back when the Assistant or you open the app again. The released app keeps running."
				>
					<Select
						id="apps-share"
						value={shareValue}
						onChange={(event) => setShare(event.target.value)}
						options={[
							{ value: OFF, label: "Off" },
							...names.map((name) => ({ value: name, label: name })),
						]}
					/>
				</Field>
				<Field
					label="Days without use before an app is offloaded"
					htmlFor="apps-days"
					help={
						parsedDays.ok
							? `0 to ${MAX_DAYS} days; 0 is never. The default is 7.`
							: parsedDays.reason
					}
				>
					<Input
						id="apps-days"
						type="text"
						inputMode="numeric"
						autoComplete="off"
						disabled={shareValue === OFF}
						value={daysText}
						onChange={(event) => setDays(event.target.value)}
					/>
				</Field>
				{error ? (
					<p role="alert" className="text-sm text-bad">
						{error}
					</p>
				) : null}
			</div>
			<ChangedMeanwhile
				show={moved.movedOn && dirtyCount > 0 && !saving}
				onLoad={letGo}
			/>
			<FormFooter
				dirtyCount={dirtyCount}
				saving={saving}
				onSave={() => void save()}
				onDiscard={letGo}
				disabledReason={
					parsedDays.ok ? undefined : "Fix the number of days first."
				}
			/>
		</section>
	);
}
