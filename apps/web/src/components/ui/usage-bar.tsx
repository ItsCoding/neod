import clsx from "clsx";

export type UsageSegment = {
	label: string;
	value: number;
	kind?: "hatched" | "ghost";
};

/** Segmented usage bar with legend (VMs / Docker / host / cache ...). */
export function UsageBar({
	segments,
	total,
	size,
	legend = true,
	format = String,
}: {
	segments: UsageSegment[];
	total?: number;
	size?: "lg" | "thin";
	legend?: boolean;
	format?: (value: number) => string;
}) {
	const sum = total ?? segments.reduce((a, s) => a + s.value, 0);
	return (
		<>
			<div
				className={clsx("usage", size && `is-${size}`)}
				role="img"
				aria-label={segments
					.map((s) => `${s.label} ${format(s.value)}`)
					.join(", ")}
			>
				{segments.map((s) => (
					<i
						key={s.label}
						className={s.kind ? `is-${s.kind}` : undefined}
						style={{ width: `${((s.value / sum) * 100).toFixed(2)}%` }}
						title={`${s.label} ${format(s.value)}`}
					/>
				))}
			</div>
			{legend ? (
				<div className="usage-legend">
					{segments.map((s) => (
						<span key={s.label}>
							<i />
							{s.label} <b>{format(s.value)}</b>
						</span>
					))}
				</div>
			) : null}
		</>
	);
}
