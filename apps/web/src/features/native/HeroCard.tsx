import type { MouseEvent, ReactNode } from "react";
import { Icon } from "@/components/icons";
import { isPlainClick, useGo } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import { Menu, type MenuItem } from "@/components/ui/menu";
import { useAppHost } from "./app-host";

export type HeroFact = { label: string; value: ReactNode };

/**
 * The top of a detail screen (native UI spec 7.4): a back link to the list, the tile and name with their badges and sub line,
 * the main actions with a "More actions" menu, and the key facts. The back link goes up to the parent screen; on the phone the
 * navigation bar has it, so it is not drawn.
 */
export function HeroCard({
	back,
	tile,
	title,
	badges,
	sub,
	facts,
	actions,
	more,
	moreLabel = "More actions",
	children,
}: {
	back?: { label: string; href: string };
	tile: ReactNode;
	title: ReactNode;
	badges?: ReactNode;
	sub?: ReactNode;
	facts?: HeroFact[];
	actions?: ReactNode;
	more?: MenuItem[];
	/** The name of the menu button, when the screen is about one named thing ("More actions for web01"). */
	moreLabel?: string;
	children?: ReactNode;
}) {
	const go = useGo();
	const phone = useAppHost()?.kind === "phone";
	const follow = (href: string) => (event: MouseEvent<HTMLAnchorElement>) => {
		if (event.defaultPrevented || !isPlainClick(event)) return;
		event.preventDefault();
		go(href);
	};
	return (
		<section className="hero">
			{back && !phone ? (
				<a className="hero-back" href={back.href} onClick={follow(back.href)}>
					<Icon name="chevron-left" />
					{back.label}
				</a>
			) : null}
			<div className="hero-row">
				<div className="hero-lead">{tile}</div>
				<div className="hero-t">
					<h1>{title}</h1>
					{badges ? <div className="hero-badges">{badges}</div> : null}
					{sub ? <div className="hero-sub">{sub}</div> : null}
				</div>
				{actions || more?.length ? (
					<div className="hero-acts">
						{actions}
						{more?.length ? (
							<Menu
								align="end"
								label={moreLabel}
								items={more}
								trigger={
									<Button
										variant="secondary"
										iconOnly
										icon="more-horizontal"
										aria-label={moreLabel}
									/>
								}
							/>
						) : null}
					</div>
				) : null}
			</div>
			{children}
			{facts?.length ? (
				<dl className="hero-facts">
					{facts.map((fact) => (
						<div key={fact.label}>
							<dt>{fact.label}</dt>
							<dd>{fact.value}</dd>
						</div>
					))}
				</dl>
			) : null}
		</section>
	);
}
