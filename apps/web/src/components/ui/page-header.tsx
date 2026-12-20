import clsx from "clsx";
import { Fragment, type ReactNode } from "react";
import { Icon, type IconName } from "@/components/icons";
import { Button, type ButtonVariant } from "./button";
import { Menu, type MenuItem } from "./menu";

export type HeaderAction = {
	label: string;
	icon?: IconName;
	variant?: ButtonVariant;
	href?: string;
	onSelect?: () => void;
	/** Only in the phone's overflow menu: on desktop the page offers the action elsewhere (its own menu). */
	menuOnly?: boolean;
};

/**
 * Desktop: secondary `actions` inline plus `primary`. Phone: `primary` plus an overflow menu built
 * from `actions` (CSS hides `.ph-secondary` and shows `.ph-more` below 720 px).
 */
export function PageHeader({
	title,
	subtitle,
	badges,
	status,
	back,
	crumbs,
	primary,
	actions = [],
}: {
	title: string;
	/** Text, or inline markup such as a highlighted count. */
	subtitle?: ReactNode;
	/** Badges next to the title (a count, "Beta"). */
	badges?: ReactNode;
	/** What state the thing is in, as a `StatusDot` with text or a badge: shown on its own line under the title. */
	status?: ReactNode;
	/** The way back from a detail page: a link above the title ("Machines"). */
	back?: { label: string; href: string };
	crumbs?: { label: string; href?: string }[];
	primary?: ReactNode;
	actions?: HeaderAction[];
}) {
	const items: MenuItem[] = actions.map((a) => ({
		label: a.label,
		icon: a.icon,
		href: a.href,
		onSelect: a.onSelect,
		danger: a.variant === "danger",
	}));
	return (
		<header className="ph">
			<div className="ph-main">
				{back ? (
					<a className="ph-back" href={back.href}>
						<Icon name="arrow-left" />
						{back.label}
					</a>
				) : null}
				{crumbs?.length ? (
					<nav className="ph-crumbs" aria-label="Breadcrumb">
						{crumbs.map((c, i) => (
							<Fragment key={c.label}>
								{c.href ? (
									<a href={c.href}>{c.label}</a>
								) : (
									<span>{c.label}</span>
								)}
								{i < crumbs.length - 1 ? <Icon name="chevron-right" /> : null}
							</Fragment>
						))}
					</nav>
				) : null}
				<h1 className="ph-title">
					{title}
					{badges}
				</h1>
				{status ? <div className="ph-status">{status}</div> : null}
				{subtitle ? <p className="ph-sub">{subtitle}</p> : null}
			</div>
			{primary || actions.length ? (
				<div className="ph-actions">
					{actions
						.filter((a) => !a.menuOnly)
						.map((a) => (
							<Button
								key={a.label}
								className="ph-secondary"
								variant={a.variant}
								icon={a.icon}
								onClick={a.onSelect}
							>
								{a.label}
							</Button>
						))}
					{primary}
					{actions.length ? (
						<Menu
							align="end"
							label="More actions"
							items={items}
							trigger={
								<Button
									iconOnly
									icon="more-horizontal"
									className="ph-more"
									aria-label="More actions"
								/>
							}
						/>
					) : null}
				</div>
			) : null}
		</header>
	);
}

export function SectionHead({
	title,
	count,
	small,
	desc,
	actions,
	lg,
}: {
	title: string;
	count?: number | string;
	small?: string;
	desc?: string;
	actions?: ReactNode;
	lg?: boolean;
}) {
	return (
		<>
			<div className={clsx("sh", lg && "sh-lg")}>
				<h2>
					{title}
					{count !== undefined ? <span className="count">{count}</span> : null}
					{small ? <small>{small}</small> : null}
				</h2>
				{actions ? <div className="row g8">{actions}</div> : null}
			</div>
			{desc ? <p className="sh-desc">{desc}</p> : null}
		</>
	);
}
