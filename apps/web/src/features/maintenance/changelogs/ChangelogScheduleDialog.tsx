import type { ChangelogSchedule } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/empty";
import { Field, Input, Select } from "@/components/ui/fields";
import { RetryButton } from "@/components/ui/retry-button";
import { Segmented } from "@/components/ui/segmented";
import { useToast } from "@/components/ui/toast";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { errorText } from "@/features/settings/format";
import { useHostInfo } from "@/lib/host";
import { trpcClient } from "@/lib/trpc";
import { WEEKDAY_OPTIONS } from "./labels";
import {
	changelogScheduleKey,
	changelogStatusKey,
	useChangelogSchedule,
} from "./queries";
import "@/features/settings/updates/updates.css";

function ScheduleForm({ schedule }: { schedule: ChangelogSchedule }) {
	const queryClient = useQueryClient();
	const retryAfterConfirm = useRetryAfterConfirm();
	const toast = useToast();
	const [enabled, setEnabled] = useState(schedule.enabled);
	const [weekday, setWeekday] = useState(schedule.weekday);
	const [time, setTime] = useState(schedule.time);
	const [busy, setBusy] = useState(false);
	useEffect(() => {
		setEnabled(schedule.enabled);
		setWeekday(schedule.weekday);
		setTime(schedule.time);
	}, [schedule]);
	const valid = /^([01]\d|2[0-3]):[0-5]\d$/.test(time);
	const changed =
		enabled !== schedule.enabled ||
		weekday !== schedule.weekday ||
		time !== schedule.time;

	async function save() {
		setBusy(true);
		try {
			await retryAfterConfirm(() =>
				trpcClient.maintenance.changelogs.schedule.set.mutate({
					enabled,
					weekday,
					time,
				}),
			);
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: changelogScheduleKey }),
				queryClient.invalidateQueries({ queryKey: changelogStatusKey }),
			]);
			toast("Changelog schedule saved", { kind: "success" });
		} catch (cause) {
			toast("Could not save the schedule", {
				kind: "error",
				sub: errorText(cause),
			});
		} finally {
			setBusy(false);
		}
	}

	return (
		<div className="stack-16">
			<Field
				label="Weekly check"
				help={
					enabled
						? "Groups of waiting updates that have no report yet are read, one model call each. A run missed while neod was off is made once, within a day."
						: "Reports are only made when you press Run now."
				}
			>
				<Segmented
					label="Weekly check"
					options={[
						{ value: "on", label: "On" },
						{ value: "off", label: "Off" },
					]}
					value={enabled ? "on" : "off"}
					onValueChange={(v) => setEnabled(v === "on")}
				/>
			</Field>
			{enabled ? (
				<div className="upd-win">
					<Field label="Day" htmlFor="chl-day">
						<Select
							id="chl-day"
							value={weekday}
							onChange={(e) =>
								setWeekday(e.target.value as ChangelogSchedule["weekday"])
							}
							options={WEEKDAY_OPTIONS}
						/>
					</Field>
					<Field
						label="Time"
						htmlFor="chl-time"
						help="Time of day on the host."
						error={valid ? undefined : "Use HH:MM"}
					>
						<Input
							id="chl-time"
							type="time"
							value={time}
							onChange={(e) => setTime(e.target.value)}
						/>
					</Field>
				</div>
			) : null}
			<div>
				<Button
					variant="primary"
					loading={busy}
					disabled={busy || !changed || !valid}
					onClick={() => void save()}
				>
					Save
				</Button>
			</div>
		</div>
	);
}

/**
 * Maintenance > Changelogs: when the weekly changelog report runs (it was a card in Settings > Updates). Opens from the
 * Schedule button of the toolbar, which already says when the next run is.
 */
export function ChangelogScheduleDialog({ onClose }: { onClose(): void }) {
	const schedule = useChangelogSchedule();
	const timeZone = useHostInfo().data?.timeZone;
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			title="Changelog schedule"
			subtitle="When neod reads the release notes of waiting updates"
			footer={null}
		>
			{schedule.isError ? (
				<Banner
					kind="error"
					title="Could not load the schedule"
					action={
						<RetryButton
							loading={schedule.isFetching}
							onClick={() => void schedule.refetch()}
						/>
					}
				>
					{errorText(schedule.error)}
				</Banner>
			) : !schedule.data ? (
				<Skeleton kind="rows" lines={3} />
			) : (
				<div className="stack-16">
					<ScheduleForm schedule={schedule.data} />
					<p className="help">
						{timeZone ? `Host time zone: ${timeZone}. ` : ""}Each model call is
						paid with the Assistant's key.
					</p>
				</div>
			)}
		</Dialog>
	);
}
