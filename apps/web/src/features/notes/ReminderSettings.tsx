// Notes settings: the time a date without a time counts as. Saved when the field is left or with Enter.
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Banner } from "@/components/ui/banner";
import {
	ChangedMeanwhile,
	goesToLoad,
} from "@/components/ui/changed-meanwhile";
import { Skeleton } from "@/components/ui/empty";
import { Field, Input } from "@/components/ui/fields";
import { useToast } from "@/components/ui/toast";
import { errorText } from "@/features/settings/format";
import { useMovedOn } from "@/lib/use-following";
import { useNotesApi } from "./queries";

const KEY = ["notes", "reminders"] as const;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const NOT_A_TIME = "Type a time, such as 09:00.";

export function ReminderSettings({ readOnly }: { readOnly: boolean }) {
	const api = useNotesApi();
	const toast = useToast();
	const client = useQueryClient();
	const state = useQuery({ queryKey: KEY, queryFn: () => api.db.reminders() });
	const [typed, setTyped] = useState<string>();
	const [problem, setProblem] = useState<string>();
	/** Typed and not saved, also for the moment the dialog closes. */
	const waiting = useRef<string>(undefined);
	const sending = useRef<string>(undefined);
	const moved = useMovedOn(state.data?.dayTime, typed !== undefined);

	const send = async (time: string) => {
		sending.current = time;
		try {
			const now = await api.db.setReminderTime({ time });
			client.setQueryData(KEY, now);
			moved.saved(now.dayTime);
		} finally {
			sending.current = undefined;
		}
	};
	const commit = async () => {
		const time = waiting.current;
		if (time === undefined || time === sending.current) return;
		if (time === state.data?.dayTime) {
			waiting.current = undefined;
			setTyped(undefined);
			return;
		}
		if (!TIME.test(time)) return setProblem(NOT_A_TIME);
		try {
			await send(time);
			if (waiting.current !== time) return;
			waiting.current = undefined;
			setTyped(undefined);
		} catch (cause) {
			setProblem(`Not saved. ${errorText(cause)}`);
		}
	};

	const leaving = useRef(() => {});
	leaving.current = () => {
		const time = waiting.current;
		if (time === undefined || time === sending.current) return;
		if (time === state.data?.dayTime) return;
		const lost = (why: string) =>
			toast(`Not saved: the time for dates without a time. ${why}`, {
				kind: "warn",
			});
		if (!TIME.test(time)) return lost(NOT_A_TIME);
		void send(time).catch((cause) => lost(errorText(cause)));
	};
	useEffect(() => () => leaving.current(), []);

	if (state.isPending) return <Skeleton lines={2} />;
	if (state.isLoadingError)
		return (
			<Banner kind="error" title="Could not read the reminder settings">
				{errorText(state.error)}
			</Banner>
		);
	return (
		<form
			onSubmit={(event) => {
				event.preventDefault();
				void commit();
			}}
		>
			<Field
				help={`For to-dos, in neod's time zone (${state.data.timeZone}).`}
				htmlFor="nt-reminder-time"
				label="A date without a time reminds at"
			>
				<Input
					disabled={readOnly}
					id="nt-reminder-time"
					onBlur={(event) => {
						if (!goesToLoad(event)) void commit();
					}}
					onChange={(event) => {
						waiting.current = event.target.value;
						setTyped(event.target.value);
						setProblem(undefined);
					}}
					type="time"
					value={typed ?? state.data.dayTime}
				/>
			</Field>
			{problem ? (
				<div className="err" role="alert">
					{problem}
				</div>
			) : null}
			<ChangedMeanwhile
				show={moved.movedOn && typed !== state.data.dayTime}
				onLoad={() => {
					waiting.current = undefined;
					setTyped(undefined);
				}}
			/>
		</form>
	);
}
