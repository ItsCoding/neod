import { Banner } from "@/components/ui/banner";
import { Field, Input } from "@/components/ui/fields";
import { Kv } from "@/components/ui/kv";
import { formatDateTime } from "../../shell/format";
import {
	confirmName,
	confirmRows,
	dumpsAfterFiles,
	isMachine,
	replaces,
} from "../model";
import type { StepProps } from "../types";

/** The last step: a summary in true words, and the typed full name for anything that replaces data. */
export function ConfirmStep({ item, draft, update, ctx }: StepProps) {
	const point = ctx.points.find((p) => p.pointId === draft.pointId);
	const label = point
		? formatDateTime(point.at, ctx.zone)
		: "the chosen backup";
	const rows = confirmRows(
		item,
		draft,
		label,
		ctx.config,
		dumpsAfterFiles(item, draft, point),
	);
	const replace = replaces(item, draft);
	const lostDisks = isMachine(item) && draft.vm === "over" && !draft.keepOld;
	return (
		<div className="stack-12">
			<p className="bk-q">Check and confirm</p>
			<Kv compact items={rows.map(([k, value]) => ({ k, value }))} />
			{lostDisks ? (
				<Banner kind="error" title="This cannot be undone">
					The current disks of {item.name} are deleted when the restore starts.
				</Banner>
			) : null}
			{replace ? (
				<Field
					label={`Type ${confirmName(item)} to confirm`}
					htmlFor="bk-restore-confirm"
				>
					<Input
						id="bk-restore-confirm"
						mono
						autoComplete="off"
						spellCheck={false}
						placeholder={confirmName(item)}
						value={draft.confirm}
						onChange={(event) => update({ confirm: event.target.value })}
					/>
				</Field>
			) : (
				<p className="bk-help">Nothing that exists now is changed.</p>
			)}
			{isMachine(item) && draft.vm === "over" && ctx.overBlock ? (
				<Banner kind="error" title="Restoring over the machine is not possible">
					{ctx.overBlock}
				</Banner>
			) : null}
		</div>
	);
}
