/** Arc gauge. Colour switches to warn above 75 % and bad above 90 % unless `kind` is set. */
export function Ring({
	value,
	max = 100,
	size = 72,
	stroke = 7,
	label,
	sub,
	kind,
}: {
	value: number;
	max?: number;
	size?: number;
	stroke?: number;
	label?: string;
	sub?: string;
	kind?: "accent" | "ok" | "warn" | "bad";
}) {
	const r = (size - stroke) / 2;
	const c = 2 * Math.PI * r;
	const p = Math.max(0, Math.min(1, value / max));
	const tone = kind ?? (p > 0.9 ? "bad" : p > 0.75 ? "warn" : "accent");
	const text = label ?? `${Math.round(p * 100)}%`;
	const mid = size / 2;
	return (
		<div className={`ring ring-${tone}`} style={{ width: size, height: size }}>
			<svg
				viewBox={`0 0 ${size} ${size}`}
				width={size}
				height={size}
				role="img"
				aria-label={sub ? `${sub} ${text}` : text}
			>
				<circle
					className="ring-track"
					cx={mid}
					cy={mid}
					r={r}
					strokeWidth={stroke}
					fill="none"
				/>
				<circle
					className="ring-arc"
					cx={mid}
					cy={mid}
					r={r}
					strokeWidth={stroke}
					fill="none"
					strokeLinecap="round"
					strokeDasharray={`${(c * p).toFixed(1)} ${c.toFixed(1)}`}
					transform={`rotate(-90 ${mid} ${mid})`}
				/>
			</svg>
			<div className="ring-c" aria-hidden="true">
				<b>{text}</b>
				{sub ? <small>{sub}</small> : null}
			</div>
		</div>
	);
}
