import {
	DRIVE_RATING_MAX_TB,
	type DriveHealthView,
	formatWritten,
} from "@neo/shared";
import { type FormEvent, useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/fields";
import { errorText } from "@/lib/errors";
import { useSetRating } from "./health-queries";

/** How much the maker of a drive says may be written to it. Left empty, the rating is taken away. */
export function RatingDialog({
	view,
	boxName,
	onClose,
}: {
	view: DriveHealthView;
	boxName: string;
	onClose: () => void;
}) {
	const [text, setText] = useState(
		view.ratingTb === null ? "" : String(view.ratingTb),
	);
	const [error, setError] = useState<string>();
	const save = useSetRating();
	const id = useId();
	const form = `${id}-form`;
	const submit = (event: FormEvent) => {
		event.preventDefault();
		const typed = text.trim().replace(",", ".");
		const ratingTb = typed === "" ? null : Number(typed);
		const written = Math.max(view.totalBytes ?? 0, view.ownBytes);
		if (ratingTb !== null) {
			if (!(ratingTb * 1e12 > written)) {
				setError(
					`Type a number larger than what is already written (${formatWritten(written)}).`,
				);
				return;
			}
			if (ratingTb > DRIVE_RATING_MAX_TB) {
				setError("Type a number up to 100,000.");
				return;
			}
		}
		setError(undefined);
		save.mutate(
			{ box: view.box, key: view.key, ratingTb },
			{ onSuccess: onClose, onError: (e) => setError(errorText(e)) },
		);
	};
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			size="sm"
			title="Maker's rating"
			subtitle={`${view.title} · ${boxName}`}
			footer={
				<>
					<Button onClick={onClose}>Cancel</Button>
					<Button
						type="submit"
						form={form}
						variant="primary"
						loading={save.isPending}
					>
						Save
					</Button>
				</>
			}
		>
			<form id={form} noValidate onSubmit={submit}>
				<Field
					label="How much the maker says may be written, in TB"
					htmlFor={id}
					help="Look for “TBW” in the data sheet. Leave it empty if you are not sure: neod then gives no number of years."
				>
					<Input
						id={id}
						inputMode="decimal"
						placeholder="for example 300"
						suffix="TB"
						invalid={error !== undefined}
						value={text}
						onChange={(event) => setText(event.target.value)}
					/>
					{error ? (
						<div className="err" role="alert">
							{error}
						</div>
					) : null}
				</Field>
			</form>
		</Dialog>
	);
}
