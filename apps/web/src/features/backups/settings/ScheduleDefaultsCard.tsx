import type { GroupSchedule, Weekday } from "@neo/shared";
import { type ReactNode, useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Card } from "@/components/ui/card";
import { Field, Input, Switch } from "@/components/ui/fields";
import { FormFooter } from "@/components/ui/form-footer";
import { useToast } from "@/components/ui/toast";
import { DaysField, RetentionFields } from "@/features/backups/shared";
import { errorText } from "@/features/settings/format";

export type DefaultsValues = GroupSchedule & { on: boolean };

/**
 * One card of Settings: the time, the days and the keep numbers a group of items follows, and (when the group has one) its switch.
 * Edits stay in the card until Save; the footer says how many there are. `extra` is for fields of the group's own (the machines'
 * UEFI and TPM switch) and `dirtyExtra` says how many of them changed.
 */
export function ScheduleDefaultsCard({
	id,
	title,
	subtitle,
	value,
	toggle,
	extra,
	extraDirty = 0,
	saveToast,
	disabledReason,
	onSave,
	onDiscardExtra,
}: {
	id: string;
	title: string;
	subtitle: string;
	value: GroupSchedule;
	toggle?: {
		label: string;
		desc: string;
		checked: boolean;
		disabledReason?: string;
	};
	extra?: ReactNode;
	extraDirty?: number;
	saveToast: string;
	disabledReason?: string;
	onSave: (values: DefaultsValues) => Promise<void>;
	onDiscardExtra?: () => void;
}) {
	const toast = useToast();
	const [on, setOn] = useState<boolean>();
	const [at, setAt] = useState<string>();
	const [days, setDays] = useState<Weekday[]>();
	const [retention, setRetention] = useState<GroupSchedule["retention"]>();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const current: DefaultsValues = {
		on: on ?? toggle?.checked ?? false,
		at: at ?? value.at,
		days: days ?? value.days,
		retention: retention ?? value.retention,
	};
	const dirty =
		(toggle && current.on !== toggle.checked ? 1 : 0) +
		(current.at !== value.at ? 1 : 0) +
		(current.days.join() !== value.days.join() ? 1 : 0) +
		(JSON.stringify(current.retention) !== JSON.stringify(value.retention)
			? 1
			: 0) +
		extraDirty;
	const discard = () => {
		setOn(undefined);
		setAt(undefined);
		setDays(undefined);
		setRetention(undefined);
		setError(undefined);
		onDiscardExtra?.();
	};
	const save = async () => {
		setBusy(true);
		setError(undefined);
		try {
			await onSave(current);
			discard();
			toast(saveToast, { kind: "success" });
		} catch (cause) {
			setError(errorText(cause));
		} finally {
			setBusy(false);
		}
	};
	return (
		<section aria-label={title}>
			<Card title={title} subtitle={subtitle}>
				<div className="stack-16">
					{toggle ? (
						<Switch
							label={toggle.label}
							desc={toggle.desc}
							checked={current.on}
							disabled={Boolean(toggle.disabledReason)}
							onChange={(event) => setOn(event.target.checked)}
						/>
					) : null}
					{toggle?.disabledReason ? (
						<p className="bk-help">{toggle.disabledReason}</p>
					) : null}
					<Field
						label="Time"
						htmlFor={`bk-${id}-time`}
						help="In the host's time zone."
					>
						<Input
							id={`bk-${id}-time`}
							type="time"
							value={current.at}
							onChange={(event) => setAt(event.target.value)}
						/>
					</Field>
					<DaysField days={current.days} onChange={setDays} />
					<div>
						<div className="label">Keep</div>
						<RetentionFields
							idPrefix={`bk-${id}-keep`}
							value={current.retention}
							onChange={setRetention}
						/>
					</div>
					{extra}
					{error ? (
						<Banner kind="error" title="The settings were not saved">
							{error}
						</Banner>
					) : null}
					<FormFooter
						dirtyCount={dirty}
						saving={busy}
						{...(disabledReason ? { disabledReason } : {})}
						onSave={() => void save()}
						onDiscard={discard}
					/>
				</div>
			</Card>
		</section>
	);
}
