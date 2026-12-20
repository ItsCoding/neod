import clsx from "clsx";

export function Progress({
	value = 0,
	max = 100,
	kind,
	label,
	ariaLabel,
	right,
	thin,
	indeterminate,
}: {
	value?: number;
	max?: number;
	kind?: "ok" | "warn" | "bad";
	label?: string;
	/** The accessible name when no visible `label` is shown. */
	ariaLabel?: string;
	right?: string;
	thin?: boolean;
	indeterminate?: boolean;
}) {
	const pct = Math.min(100, Math.max(0, (value / max) * 100));
	return (
		<>
			{label || right ? (
				<div className="progress-l">
					<span>{label}</span>
					<b>{right}</b>
				</div>
			) : null}
			<div
				className={clsx(
					"progress",
					kind && `is-${kind}`,
					thin && "is-thin",
					indeterminate && "is-indeterminate",
				)}
				role="progressbar"
				aria-label={label ?? ariaLabel ?? "Progress"}
				aria-valuemin={0}
				aria-valuemax={100}
				aria-valuenow={indeterminate ? undefined : Math.round(pct)}
			>
				<i style={{ width: `${pct}%` }} />
			</div>
		</>
	);
}
