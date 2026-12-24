import { Banner } from "@/components/ui/banner";
import { Field, Input } from "@/components/ui/fields";
import { Kv } from "@/components/ui/kv";
import { OnlyCopyNotice } from "@/features/machines/move/OnlyCopyNotice";
import { formatDateTime } from "../../shell/format";
import {
	confirmName,
	confirmRows,
	dumpsAfterFiles,
	isMachine,
	replaces,
	shownBox,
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
		point,
	);
	// where a new machine is made, when there is a choice (the owner sees it before anything is copied)
	if (isMachine(item) && draft.vm === "new" && ctx.boxes.length > 0) {
		const id = shownBox(draft.box, ctx.machine, ctx.boxes);
		const name =
			ctx.boxes.find((b) => b.id === id)?.name ??
			ctx.serverName ??
			"This server";
		rows.splice(3, 0, ["Box", name]);
	}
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
			{/* a restore that leaves the UEFI and TPM state alone loses none of it */}
			{isMachine(item) &&
			draft.vm === "over" &&
			draft.firmware &&
			ctx.machine ? (
				<OnlyCopyNotice machine={ctx.machine} what="restore over" />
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
