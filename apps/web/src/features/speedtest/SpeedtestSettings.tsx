import {
	DEFAULT_SPEEDTEST_INTERVAL_MINUTES,
	MAX_SPEEDTEST_INTERVAL_MINUTES,
	MIN_SPEEDTEST_INTERVAL_MINUTES,
} from "@neo/shared";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Card } from "@/components/ui/card";
import { ChangedMeanwhile } from "@/components/ui/changed-meanwhile";
import { Skeleton } from "@/components/ui/empty";
import { Field, Input, Select, Switch } from "@/components/ui/fields";
import { FormFooter } from "@/components/ui/form-footer";
import { RetryButton } from "@/components/ui/retry-button";
import { useToast } from "@/components/ui/toast";
import { errorText } from "@/lib/errors";
import { useFeatures } from "@/lib/features";
import { useToggleMutation } from "@/lib/mutations";
import { trpcClient } from "@/lib/trpc";
import { useMovedOn } from "@/lib/use-following";
import { formatBytes, formatInterval } from "./format";
import {
	settingsKey,
	stateKey,
	useLatestRun,
	useSaveSettings,
	useSettings,
} from "./queries";

export type Unit = "minutes" | "hours" | "days";

const FACTOR: Record<Unit, number> = { minutes: 1, hours: 60, days: 1440 };
const UNITS: Unit[] = ["minutes", "hours", "days"];
const MONTH_MINUTES = 30 * 1440;
/** What a run moves on a 150/25 Mbps line, for the estimate before the first run. */
const FIRST_ESTIMATE = "About 200 MB per test on a 150/25 Mbps line";
export const RANGE_MESSAGE = "Choose between 15 minutes and 30 days";

/** The largest unit that divides the interval without a rest: 360 is 6 hours, 2880 is 2 days, 90 is 90 minutes. */
export function splitInterval(minutes: number): {
	value: number;
	unit: Unit;
} {
	if (minutes % FACTOR.days === 0)
		return { value: minutes / FACTOR.days, unit: "days" };
	if (minutes % FACTOR.hours === 0)
		return { value: minutes / FACTOR.hours, unit: "hours" };
	return { value: minutes, unit: "minutes" };
}

/** The interval in minutes for what was typed, or null when it is not a whole number of minutes within 15 minutes to 30 days. */
export function toMinutes(value: string, unit: Unit): number | null {
	if (!/^\d+$/.test(value.trim())) return null;
	const minutes = Number(value) * FACTOR[unit];
	return Number.isSafeInteger(minutes) &&
		minutes >= MIN_SPEEDTEST_INTERVAL_MINUTES &&
		minutes <= MAX_SPEEDTEST_INTERVAL_MINUTES
		? minutes
		: null;
}

type Typed = { value: string; unit: Unit };

/**
 * The data a run moves, from the bytes of the latest finished (`ok`) run: per test, and per month at the chosen interval. Before any run it
 * says what a run costs on a 150/25 Mbps line.
 */
export function estimateText(
	perTestBytes: number | null,
	intervalMinutes: number | null,
): string {
	if (perTestBytes === null || perTestBytes <= 0) return FIRST_ESTIMATE;
	const per = formatBytes(perTestBytes);
	if (intervalMinutes === null) return `About ${per} per test`;
	return `About ${formatBytes(perTestBytes * (MONTH_MINUTES / intervalMinutes))} a month (${per} per test)`;
}

/**
 * Network › Automation, section "Speed test": the schedule (off, or every N minutes, hours or days), the data it costs, who is
 * asked. The switch saves at once; the interval is a form with a Save button (design rule 9).
 */
export function SpeedtestSettings() {
	const features = useFeatures();
	// without the feature the server has no such router: nothing is asked
	const enabled = features?.includes("activity") === true;
	const settings = useSettings(enabled);
	const latest = useLatestRun(enabled);
	const save = useSaveSettings();
	const toast = useToast();
	const [typed, setTyped] = useState<Typed | null>(null);
	const moved = useMovedOn(settings.data?.intervalMinutes, typed !== null);
	const schedule = useToggleMutation({
		mutationFn: (next) =>
			trpcClient.speedtest.settings.set.mutate({
				intervalMinutes: next ? DEFAULT_SPEEDTEST_INTERVAL_MINUTES : null,
			}),
		queryKey: settingsKey,
		apply: (_current, next: boolean) => ({
			intervalMinutes: next ? DEFAULT_SPEEDTEST_INTERVAL_MINUTES : null,
		}),
		invalidate: [settingsKey, stateKey],
		errorTitle: "Could not change the speed test schedule",
	});
	if (!enabled) return null;
	if (settings.isLoadingError)
		return (
			<Card title="Speed test">
				<Banner
					kind="error"
					title="The speed test settings could not be read"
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
	if (!settings.data)
		return (
			<Card
				title="Speed test"
				subtitle="Measures the line against Cloudflare's speed test servers"
			>
				<Skeleton lines={3} />
			</Card>
		);

	const saved = settings.data.intervalMinutes;
	const on = schedule.pendingValue ?? saved !== null;
	const split = splitInterval(saved ?? DEFAULT_SPEEDTEST_INTERVAL_MINUTES);
	const shown: Typed = typed ?? {
		value: String(split.value),
		unit: split.unit,
	};
	const minutes = toMinutes(shown.value, shown.unit);
	const invalid = on && minutes === null;
	const dirty = on && typed !== null && minutes !== saved;
	// a partial run stopped early and moved less: only a finished run says what a test costs
	const bytes =
		latest.data?.status === "ok"
			? (latest.data.bytesDown ?? 0) + (latest.data.bytesUp ?? 0)
			: null;
	const commit = () => {
		if (minutes === null || !dirty) return;
		save.mutate(
			{ intervalMinutes: minutes },
			{
				onSuccess: () => {
					setTyped((now) => (now === typed ? null : now));
					moved.saved(minutes);
					toast("Speed test schedule saved", { kind: "success" });
				},
			},
		);
	};

	return (
		<Card
			title="Speed test"
			subtitle="Measures the line against Cloudflare's speed test servers"
		>
			<form
				className="stack-16"
				onSubmit={(e) => {
					e.preventDefault();
					commit();
				}}
			>
				<Switch
					label="Test the line on a schedule"
					desc={`Currently ${saved === null ? "off" : formatInterval(saved)}`}
					checked={on}
					disabled={schedule.pending}
					onChange={(e) => {
						setTyped(null);
						schedule.toggle(e.currentTarget.checked);
					}}
				/>
				{on ? (
					<div className="row g8 sp-interval">
						<Field
							label="Run a test every"
							htmlFor="sp-interval"
							error={invalid ? RANGE_MESSAGE : undefined}
						>
							<div className="row g8">
								<Input
									id="sp-interval"
									type="number"
									inputMode="numeric"
									min={1}
									value={shown.value}
									invalid={invalid}
									onChange={(e) =>
										setTyped({ ...shown, value: e.currentTarget.value })
									}
								/>
								<Select
									aria-label="Unit"
									value={shown.unit}
									onChange={(e) =>
										setTyped({ ...shown, unit: e.currentTarget.value as Unit })
									}
									options={UNITS}
								/>
							</div>
						</Field>
					</div>
				) : null}
				<p className="muted t13">
					{estimateText(bytes, on ? (minutes ?? saved) : null)}
				</p>
				<p className="muted t13">
					The test talks to Cloudflare (speed.cloudflare.com), which sees this
					host's public address.
				</p>
				<ChangedMeanwhile
					show={moved.movedOn && dirty && !save.isPending}
					onLoad={() => setTyped(null)}
				/>
				<FormFooter
					dirtyCount={dirty ? 1 : 0}
					saving={save.isPending}
					onSave={commit}
					onDiscard={() => setTyped(null)}
					disabledReason={invalid ? "Fix the interval first." : undefined}
				/>
			</form>
		</Card>
	);
}
