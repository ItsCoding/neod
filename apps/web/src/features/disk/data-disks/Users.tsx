import type { DataDiskUser } from "@neo/shared";
import type { ReactNode } from "react";
import { Icon, type IconName } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { userLink } from "./words";

const ICON: Record<DataDiskUser["kind"], IconName> = {
	machine: "monitor",
	app: "package",
	docker: "layers",
	drop: "inbox",
};

/** Brings the part of the Drives page about Docker's images into view: it is on this page, further down. */
export function showDockerImages(): void {
	const part = document.querySelector<HTMLElement>(".dsk-store");
	part?.scrollIntoView({ block: "center" });
	part?.querySelector<HTMLElement>("button")?.focus({ preventScroll: true });
}

function Link({
	user,
	className,
	onLeave,
	children,
}: {
	user: DataDiskUser;
	className: string;
	onLeave?: (() => void) | undefined;
	children: ReactNode;
}) {
	const { href } = userLink(user);
	if (user.kind === "docker")
		return (
			<button
				type="button"
				className={className}
				onClick={() => {
					onLeave?.();
					// after a dialog that covered the page is gone
					setTimeout(showDockerImages, 0);
				}}
			>
				{children}
			</button>
		);
	return href === null ? (
		<span className={className}>{children}</span>
	) : (
		<NavLink className={className} href={href} onClick={onLeave}>
			{children}
		</NavLink>
	);
}

/** "Used by": a chip for each, with the way to it. */
export function UserChips({ users }: { users: readonly DataDiskUser[] }) {
	return (
		<ul className="ddk-uses" aria-label="Used by">
			{users.map((user) => (
				<li key={`${user.kind}:${user.name}`}>
					<Link user={user} className="ddk-use">
						<Icon name={ICON[user.kind]} size="sm" />
						{userLink(user).name}
					</Link>
				</li>
			))}
		</ul>
	);
}

/** The same as rows that say what each keeps on the disk, for a dialog. */
export function UserRows({
	users,
	onLeave,
}: {
	users: readonly DataDiskUser[];
	onLeave: () => void;
}) {
	return (
		<ul className="ddk-rows">
			{users.map((user) => {
				const { name, what } = userLink(user);
				return (
					<li key={`${user.kind}:${user.name}`}>
						<Icon name={ICON[user.kind]} />
						<span>
							<Link user={user} className="btn-link" onLeave={onLeave}>
								{name}
							</Link>{" "}
							{what}
						</span>
					</li>
				);
			})}
		</ul>
	);
}
