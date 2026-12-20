import { RadioCards } from "@/components/ui/fields";
import { whatOptions } from "../model";
import type { StepProps } from "../types";

/** Step 2: what to restore. A machine is always whole; stacks have volumes and the project folder; files picked in Browse arrive as their own choice. */
export function WhatStep({ item, draft, update, ctx }: StepProps) {
	const point = ctx.points.find((p) => p.pointId === draft.pointId);
	const options = whatOptions(item, ctx.config, ctx.paths, point);
	const current =
		options.find((o) => JSON.stringify(o.what) === JSON.stringify(draft.what))
			?.id ?? options[0]?.id;
	return (
		<div className="stack-12">
			<p className="bk-q">What to restore</p>
			<RadioCards
				name="bk-restore-what"
				value={current ?? ""}
				onValueChange={(id) => {
					const next = options.find((o) => o.id === id);
					if (next) update({ what: next.what });
				}}
				options={options.map((o) => ({
					value: o.id,
					title: o.title,
					desc: o.desc,
				}))}
			/>
		</div>
	);
}
