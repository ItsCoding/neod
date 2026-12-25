import { Icon } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { Card } from "@/components/ui/card";
import { OUTSIDE_PATH, OUTSIDE_TITLE } from "./model";
import type { OutsideApp } from "./queries";
import "./outside.css";

/** On a guest's page: which of the apps outside they may use. It is changed on the page of those apps. */
export function GuestOutsideCard({ apps }: { apps: readonly OutsideApp[] }) {
	return (
		<Card title={OUTSIDE_TITLE} flush>
			<ul className="gs-rows">
				{apps.map((app) => (
					<li className="gs-row" key={app.id}>
						<span
							className={app.cloudflare ? "so-tile is-cloudflare" : "so-tile"}
							aria-hidden="true"
						>
							<Icon name={app.cloudflare ? "shield" : "grid"} />
						</span>
						<div className="gs-main">
							<b>{app.name}</b>
						</div>
					</li>
				))}
				{apps.length === 0 ? (
					<li className="gs-row">
						<div className="gs-main">
							<span>None of the apps there.</span>
						</div>
					</li>
				) : null}
				<li className="gs-row">
					<NavLink className="btn btn-secondary btn-sm" href={OUTSIDE_PATH}>
						Change at {OUTSIDE_TITLE}
					</NavLink>
				</li>
			</ul>
		</Card>
	);
}
