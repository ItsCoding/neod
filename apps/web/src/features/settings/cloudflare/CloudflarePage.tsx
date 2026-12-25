import { Navigate } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { Banner } from "@/components/ui/banner";
import { Skeleton } from "@/components/ui/empty";
import { RetryButton } from "@/components/ui/retry-button";
import { useFeatures } from "@/lib/features";
import { useHostInfo } from "@/lib/host";
import { errorText } from "../format";
import { SettingsHead } from "../SettingsHead";
import { firstPage } from "../sections";
import { LeftPublic } from "../sign-in-outside/LeftPublic";
import { AccessCard } from "./AccessCard";
import { AccountCard } from "./AccountCard";
import { GeneratedConfigCard } from "./GeneratedConfigCard";
import { HealthCard } from "./HealthCard";
import { HostnamesMirror } from "./HostnamesMirror";
import { MaintenanceCard } from "./MaintenanceCard";
import { PanelPublishCard } from "./PanelPublishCard";
import { useTunnelStatus } from "./queries";
import { TokenStep } from "./TokenStep";
import { TunnelCard } from "./TunnelCard";
import "../settings.css";
import "./cloudflare.css";

/** The sub-sections of the page once a token is saved, in the order the work goes: connect, set who may log in, name the stacks. */
const GROUPS = [
	{ id: "cloudflare-connection", label: "Connection" },
	{ id: "cloudflare-access", label: "Access policy" },
	{ id: "cloudflare-addresses", label: "Public addresses" },
] as const;

function Group({
	id,
	title,
	children,
}: {
	id: (typeof GROUPS)[number]["id"];
	title: string;
	children: ReactNode;
}) {
	return (
		<section id={id} aria-labelledby={`${id}-h`} className="cf-group">
			<h2 id={`${id}-h`} className="cf-group-h">
				{title}
			</h2>
			<div className="set-sections">{children}</div>
		</section>
	);
}

/** The jump links to the sub-sections (buttons that scroll, so the router is not asked to go to a hash). */
function GroupNav() {
	return (
		<nav className="cf-nav" aria-label="Sections of this page">
			{GROUPS.map((group) => (
				<button
					key={group.id}
					type="button"
					className="chip"
					onClick={(event) =>
						event.currentTarget
							.closest(".set")
							?.querySelector(`#${group.id}`)
							?.scrollIntoView({ behavior: "smooth", block: "start" })
					}
				>
					{group.label}
				</button>
			))}
		</nav>
	);
}

/**
 * Settings > Cloudflare. Until a token is saved only the token step shows (what the token needs and the button that adds it).
 * With a token: Connection (tunnel, health, token), Access policy (login methods, the panel) and Public addresses. Only with
 * `docker.tunnel`.
 */
export function CloudflarePage() {
	const features = useFeatures();
	const on = features?.includes("docker.tunnel") ?? false;
	const host = useHostInfo();
	const status = useTunnelStatus(on);
	if (features && !on)
		return <Navigate to={firstPage(features).href} replace />;
	const data = status.data;
	const timeZone = host.data?.timeZone;
	return (
		<div className="set">
			<SettingsHead current="cloudflare" />
			<div className="set-sections">
				<LeftPublic />
				{status.isError ? (
					<Banner
						kind="error"
						title="Could not read the Cloudflare state"
						action={
							<RetryButton
								loading={status.isFetching}
								onClick={() => void status.refetch()}
							/>
						}
					>
						{errorText(status.error)}
					</Banner>
				) : data && !data.configured ? (
					<TokenStep />
				) : data ? (
					<>
						<GroupNav />
						<Group id="cloudflare-connection" title="Connection">
							<TunnelCard
								// A reload of the status after create or restart keeps the form fields.
								status={data}
								timeZone={timeZone}
							/>
							<HealthCard status={data} timeZone={timeZone} />
							<AccountCard status={data} timeZone={timeZone} />
							<MaintenanceCard configured={data.configured} />
						</Group>
						<Group id="cloudflare-access" title="Access policy">
							<AccessCard
								key={`${data.access.teamDomain}|${data.access.sessionDuration}|${data.access.defaultEmails.join(",")}`}
								status={data}
							/>
							<PanelPublishCard
								key={`${data.panel.enabled}|${data.panel.label}|${data.panel.emails.join(",")}|${data.panel.idpIds?.join(",") ?? ""}`}
								status={data}
							/>
						</Group>
						<Group id="cloudflare-addresses" title="Public addresses">
							<HostnamesMirror />
							<GeneratedConfigCard />
						</Group>
					</>
				) : (
					<Skeleton kind="rows" lines={3} />
				)}
			</div>
		</div>
	);
}
