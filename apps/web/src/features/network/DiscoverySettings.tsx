import {
	DEFAULT_SWEEP_MINUTES,
	type LanSettings,
	MAX_SWEEP_MINUTES,
} from "@neo/shared";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Card } from "@/components/ui/card";
import { ChangedMeanwhile } from "@/components/ui/changed-meanwhile";
import { Skeleton } from "@/components/ui/empty";
import { Field, Input, Switch } from "@/components/ui/fields";
import { FormFooter } from "@/components/ui/form-footer";
import { RetryButton } from "@/components/ui/retry-button";
import { useToast } from "@/components/ui/toast";
import { errorText } from "@/lib/errors";
import { useToggleMutation } from "@/lib/mutations";
import { trpcClient } from "@/lib/trpc";
import { useMovedOn } from "@/lib/use-following";
import {
	settingsKey,
	topologyKey,
	useCanChange,
	useLanSettings,
	useSaveDiscovery,
} from "./queries";

export const SWEEP_RANGE_MESSAGE = `Choose between 1 and ${MAX_SWEEP_MINUTES} minutes`;

/** The whole minutes typed, within 1 to 60; null for anything else. */
export function toSweepMinutes(text: string): number | null {
	if (!/^\d+$/.test(text.trim())) return null;
	const n = Number(text);
	return n >= 1 && n <= MAX_SWEEP_MINUTES ? n : null;
}

/**
 * Network › Automation, section "Discovery": whether and how often neo looks for devices, and whether private addresses raise the
 * new-device alert. The switches save at once; the number of minutes is a form with a Save button (design rule 9).
 */
export function DiscoverySettings() {
	const settings = useLanSettings();
	const save = useSaveDiscovery();
	const canChange = useCanChange();
	const toast = useToast();
	const [typed, setTyped] = useState<string | null>(null);
	const current = settings.data;
	const moved = useMovedOn(current?.sweepMinutes, typed !== null);
	const keep = { invalidate: [settingsKey, topologyKey] };

	const sweep = useToggleMutation({
		mutationFn: (next) =>
			trpcClient.lan.setSettings.mutate({
				sweepMinutes: next ? DEFAULT_SWEEP_MINUTES : 0,
				mutePrivate: current?.mutePrivate ?? false,
			}),
		queryKey: settingsKey,
		apply: (s: LanSettings, next) => ({
			...s,
			sweepMinutes: next ? DEFAULT_SWEEP_MINUTES : 0,
		}),
		errorTitle: "Could not change how neod looks for devices",
		...keep,
	});
	const mute = useToggleMutation({
		mutationFn: (next) =>
			trpcClient.lan.setSettings.mutate({
				sweepMinutes: current?.sweepMinutes ?? 0,
				mutePrivate: next,
			}),
		queryKey: settingsKey,
		apply: (s: LanSettings, next) => ({ ...s, mutePrivate: next }),
		errorTitle: "Could not change the alerts for private addresses",
		...keep,
	});

	if (settings.isLoadingError)
		return (
			<Card title="Discovery">
				<Banner
					kind="error"
					title="The discovery settings could not be read"
					action={
						<RetryButton
							loading={settings.isFetching}
							onClick={() => void settings.refetch()}
						/>
					}
				>
					{errorText(settings.error, "")}
				</Banner>
			</Card>
		);
	if (!current)
		return (
			<Card
				title="Discovery"
				subtitle="How neod finds the devices on the network"
			>
				<Skeleton lines={3} />
			</Card>
		);

	const on = sweep.pendingValue ?? current.sweepMinutes > 0;
	const text = typed ?? String(current.sweepMinutes || DEFAULT_SWEEP_MINUTES);
	const minutes = toSweepMinutes(text);
	const invalid = on && minutes === null;
	const dirty = typed !== null && minutes !== current.sweepMinutes;
	const commit = () => {
		if (minutes === null || !dirty) return;
		save.mutate(
			{ sweepMinutes: minutes, mutePrivate: current.mutePrivate },
			{
				onSuccess: () => {
					setTyped((now) => (now === typed ? null : now));
					moved.saved(minutes);
					toast("Discovery settings saved", { kind: "success" });
				},
			},
		);
	};

	return (
		<Card
			title="Discovery"
			subtitle="How neod finds the devices on the network"
		>
			<form
				className="stack-16"
				onSubmit={(e) => {
					e.preventDefault();
					commit();
				}}
			>
				<Switch
					label="Look for devices on a schedule"
					desc={
						current.sweepMinutes === 0
							? "Currently off: neod only learns devices from what it already sees"
							: `Currently every ${current.sweepMinutes} ${current.sweepMinutes === 1 ? "minute" : "minutes"}`
					}
					checked={on}
					disabled={!canChange || sweep.pending || mute.pending}
					onChange={(e) => {
						setTyped(null);
						sweep.toggle(e.currentTarget.checked);
					}}
				/>
				{on ? (
					<Field
						label="Look every"
						htmlFor="net-sweep-minutes"
						help="minutes"
						error={invalid ? SWEEP_RANGE_MESSAGE : undefined}
					>
						<Input
							id="net-sweep-minutes"
							type="number"
							inputMode="numeric"
							min={1}
							max={MAX_SWEEP_MINUTES}
							value={text}
							invalid={invalid}
							disabled={!canChange}
							onChange={(e) => setTyped(e.currentTarget.value)}
						/>
					</Field>
				) : null}
				<Switch
					label="Mute alerts for private addresses"
					desc="A phone that uses a different address on every network raises no new-device alert"
					checked={mute.pendingValue ?? current.mutePrivate}
					disabled={!canChange || mute.pending || sweep.pending}
					onChange={(e) => mute.toggle(e.currentTarget.checked)}
				/>
				<p className="muted t13">
					Each look sends one small packet to every address of the network, 50 a
					second. Nothing leaves the network.
				</p>
				<ChangedMeanwhile
					show={moved.movedOn && dirty && !save.isPending}
					onLoad={() => setTyped(null)}
				/>
				{canChange ? (
					<FormFooter
						dirtyCount={dirty && on ? 1 : 0}
						saving={save.isPending}
						onSave={commit}
						onDiscard={() => setTyped(null)}
						disabledReason={invalid ? "Fix the minutes first." : undefined}
					/>
				) : null}
			</form>
		</Card>
	);
}
