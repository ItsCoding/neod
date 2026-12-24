import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/empty";
import { SectionHead } from "@/components/ui/page-header";
import { useFeatures } from "@/lib/features";

/** The features the server has built and switched on. Read-only: off features are hidden, not shown disabled. */
export function FeaturesCard() {
	const features = useFeatures();
	const [shown, setShown] = useState(false);
	return (
		<section aria-label="Features">
			<SectionHead
				title="Features"
				desc="What this server has built and switched on. Change them in NEO_FEATURES in /etc/neo/neo.env."
			/>
			<div className="card card-b">
				{features === undefined ? (
					<Skeleton kind="rows" lines={2} />
				) : features.length === 0 ? (
					<p className="muted">No features are switched on.</p>
				) : (
					<>
						<div className="row g8 wrap-f">
							<span className="grow">
								{features.length === 1
									? "1 feature is on."
									: `${features.length} features are on.`}
							</span>
							<Button
								size="sm"
								aria-expanded={shown}
								aria-controls="set-feature-chips"
								onClick={() => setShown((value) => !value)}
							>
								{shown ? "Hide features" : "Show features"}
							</Button>
						</div>
						{shown ? (
							<ul id="set-feature-chips" className="set-feature-list mt12">
								{features.map((feature) => (
									<li key={feature}>
										<code className="m">{feature}</code>
									</li>
								))}
							</ul>
						) : null}
					</>
				)}
			</div>
		</section>
	);
}
