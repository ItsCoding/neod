import {
	findStackTemplate,
	STACK_TEMPLATES,
	type StackTemplate,
} from "@neo/shared";
import { useState } from "react";
import { Icon } from "@/components/icons";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Field, Select } from "@/components/ui/fields";
import { STARTER } from "@/features/docker/wizard/state";

/** True while the editor still holds the starter file or one of the templates: choosing another one needs no question. */
export const isUnedited = (text: string): boolean =>
	text.trim() === "" ||
	text === STARTER ||
	STACK_TEMPLATES.some((t) => t.compose === text);

/**
 * "Start from a template": a short list bundled with the app (nothing is fetched). Choosing one puts its file into the
 * editor; the check and the approval gate run on it like on any text. A file the owner has edited is only replaced after
 * a question.
 */
export function TemplatePicker({
	text,
	onPick,
}: {
	text: string;
	onPick: (template: StackTemplate) => void;
}) {
	const [asking, setAsking] = useState<StackTemplate | null>(null);
	const current = STACK_TEMPLATES.find((t) => t.compose === text);
	const choose = (id: string) => {
		const template = findStackTemplate(id);
		if (!template) return;
		if (isUnedited(text)) onPick(template);
		else setAsking(template);
	};
	return (
		<div className="dkr-tpl">
			<Field
				label="Start from a template"
				htmlFor="tpl"
				optional
				help={
					current
						? current.description
						: "A few small, ready-made compose files with pinned image versions. You can change everything below."
				}
			>
				<Select
					id="tpl"
					value={current?.id ?? ""}
					options={[
						{ value: "", label: "Choose a template…" },
						...STACK_TEMPLATES.map((t) => ({ value: t.id, label: t.title })),
					]}
					onChange={(e) => choose(e.target.value)}
				/>
			</Field>
			{current && current.variables.length > 0 ? (
				<p className="help">
					<Icon name="info" size="sm" /> Needs{" "}
					{current.variables.map((v) => (
						<code key={v.name} className="m">
							{v.name}{" "}
						</code>
					))}
					: {current.variables.map((v) => v.hint).join(" ")}
				</p>
			) : null}
			{asking ? (
				<ConfirmDialog
					open
					onOpenChange={(open) => !open && setAsking(null)}
					title="Replace your compose file?"
					message={
						<>
							The editor holds changes of yours. Starting from{" "}
							<b>{asking.title}</b> replaces the whole file.
						</>
					}
					confirmLabel="Replace file"
					danger
					onConfirm={() => {
						onPick(asking);
						setAsking(null);
					}}
				/>
			) : null}
		</div>
	);
}
