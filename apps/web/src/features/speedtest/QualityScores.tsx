import type { SpeedtestScores } from "@neo/shared";
import { Card } from "@/components/ui/card";

const ROWS: { key: keyof SpeedtestScores; label: string }[] = [
	{ key: "streaming", label: "Streaming" },
	{ key: "gaming", label: "Gaming" },
	{ key: "rtc", label: "Video calls" },
];

/** Streaming, gaming and video calls, 1 to 5 stars each (Cloudflare's AIM scores); a dash when the run could not score them. */
export function QualityScores({ scores }: { scores: SpeedtestScores | null }) {
	return (
		<Card
			title="Network quality"
			subtitle="How well this line suits each use, from speed, delay, jitter and loss"
		>
			<ul className="sp-scores">
				{ROWS.map(({ key, label }) => {
					const stars = scores?.[key] ?? 0;
					return (
						<li key={key}>
							<span>{label}</span>
							{stars > 0 ? (
								<span
									className="sp-stars"
									role="img"
									aria-label={`${label}: ${stars} of 5`}
								>
									{[1, 2, 3, 4, 5].map((n) => (
										<span
											key={n}
											aria-hidden="true"
											className={n <= stars ? "on" : undefined}
										>
											★
										</span>
									))}
								</span>
							) : (
								<span
									className="muted"
									role="img"
									aria-label={`${label}: not scored`}
								>
									—
								</span>
							)}
						</li>
					);
				})}
			</ul>
		</Card>
	);
}
