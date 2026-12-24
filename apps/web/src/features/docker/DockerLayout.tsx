import type { Stack } from "@neo/shared";
import { useRouterState } from "@tanstack/react-router";
import { createContext, type ReactNode, useContext, useState } from "react";
import "./docker.css";
import { Icon } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import { PageHeader } from "@/components/ui/page-header";
import { StatusDot } from "@/components/ui/status-dot";
import { NoBuildContext } from "@/features/docker/boxes";
import { isAway, isCutOff } from "@/features/docker/format";
import { PublicUrlsDialog } from "@/features/docker/PublicUrlsDialog";
import {
	useContainers,
	useDockerFeatures,
	useImages,
	useNetworks,
	useVolumes,
} from "@/features/docker/queries";
import { SubNav, sectionOf } from "@/features/docker/SubNav";
import { awayWord } from "@/features/docker/stack-box";
import {
	tunnelKind,
	tunnelText,
	useTunnelStatus,
} from "@/features/docker/tunnel";
import { type StacksStatus, useStacks } from "@/features/docker/useStacks";
import { useMachineBoxes } from "@/features/machines/useMachineBoxes";
import { useAppHost, useWideLayout } from "@/features/native/app-host";
import { useScreen } from "@/features/native/ScreenChrome";

type DockerData = {
	stacks: Stack[];
	status: StacksStatus;
	error: Error | null;
	retry: () => void;
};

const DockerDataContext = createContext<DockerData | null>(null);

/** The stacks of the Docker list pages (one `stacks.watch` subscription for the whole section). */
export function useDockerData(): DockerData {
	const data = useContext(DockerDataContext);
	if (!data) throw new Error("useDockerData needs a DockerLayout above it");
	return data;
}

function TunnelChip({ count, onOpen }: { count: number; onOpen: () => void }) {
	const status = useTunnelStatus(true);
	return (
		<button
			type="button"
			className="dkr-tchip"
			aria-label="Public addresses"
			onClick={onOpen}
		>
			<StatusDot kind={tunnelKind(status.data)} />
			<span>
				<b>Cloudflare Tunnel</b> {tunnelText(status.data)}
			</span>
			<em>
				{count} public address{count === 1 ? "" : "es"}
			</em>
			<Icon name="chevron-right" size="sm" />
		</button>
	);
}

/**
 * "5 stacks · 12 containers · 1 restarting" (or "· 2 stopped", "· all running"): the line under the title. A box that is
 * offline, or otherwise not there, is said instead: nothing is known of what it runs.
 */
function subtitleOf(
	stacks: Stack[],
	containerCount: number | undefined,
	away: string[],
) {
	// nothing is known of a stack whose box is away
	const known = stacks.filter((s) => !isAway(s));
	const restarting = known.filter((s) => s.state === "crashloop").length;
	const stopped = known.filter((s) => s.state === "stopped").length;
	const cutOff = known.filter(isCutOff).length;
	const lead = `${stacks.length} stack${stacks.length === 1 ? "" : "s"}${
		containerCount !== undefined ? ` · ${containerCount} containers` : ""
	}`;
	const tail = restarting
		? `${restarting} restarting`
		: cutOff
			? `${cutOff} need${cutOff === 1 ? "s" : ""} attention`
			: away.length
				? away.join(", ")
				: stopped
					? `${stopped} stopped`
					: stacks.length
						? "all running"
						: "";
	return {
		lead,
		tail,
		restarting: restarting > 0,
		text: tail ? `${lead} · ${tail}` : lead,
	};
}

/**
 * Chrome of the Docker list pages. In the classic layout: header, section pills, tunnel chip. In the native shell the title,
 * subtitle and actions go to the window's title bar or the phone's navigation bar (`useScreen`) and the roots are the
 * sidebar's (or the phone's pill tabs); a window too narrow for a sidebar keeps the pills.
 */
export function DockerLayout({ children }: { children: ReactNode }) {
	const data = useStacks();
	const features = useDockerFeatures();
	const containers = useContainers();
	const images = useImages({ everywhere: true });
	const volumes = useVolumes();
	const networks = useNetworks();
	const pathname = useRouterState({ select: (s) => s.location.pathname });
	const host = useAppHost();
	const wide = useWideLayout();
	const [urls, setUrls] = useState(false);
	/** The other box the page shows, on which nothing can be built yet. */
	const [noBuildOn, setNoBuildOn] = useState<string>();
	const section = sectionOf(pathname);
	const native = host !== null;
	// The pills are the sidebar's on a wide window and the phone shell's on the phone; the classic layout and a window under
	// 640 px (no sidebar) draw them here.
	const ownPills = host === null || (host.kind === "window" && !host.wide);

	const publicCount = data.stacks.reduce(
		(n, s) => n + s.publicHostnames.length,
		0,
	);
	const containerCount = containers.data?.length;
	// every box with stacks that cannot say what they do now
	const away = useMachineBoxes()
		.boxes.filter(
			(box) =>
				box.link !== "online" && data.stacks.some((s) => s.box === box.id),
		)
		.map((box) => `${box.name} ${awayWord(box)}`);
	const subtitle = subtitleOf(data.stacks, containerCount, away);

	useScreen(
		native
			? {
					title: "Docker",
					subtitle: subtitle.text,
					actions: [
						{
							id: "new",
							label: "New stack",
							icon: "plus",
							href: "/docker/new",
							primary: true,
						},
						...(features.tunnel
							? [
									{
										id: "urls",
										label: "Public addresses",
										icon: "globe" as const,
										onSelect: () => setUrls(true),
									},
								]
							: []),
						{
							id: "pull",
							label: "Pull image",
							icon: "download",
							href: "/docker/images?pull=1",
						},
						...(section === "images"
							? [
									{
										id: "dockerfile",
										label: noBuildOn
											? `From Dockerfile (not on ${noBuildOn} yet)`
											: "From Dockerfile",
										icon: "package" as const,
										href: "/docker/images?dockerfile=1",
										disabled: noBuildOn !== undefined,
									},
								]
							: []),
					],
				}
			: null,
	);

	return (
		<DockerDataContext.Provider value={data}>
			{native ? null : (
				<PageHeader
					title="Docker"
					subtitle={
						<>
							{subtitle.lead}
							{subtitle.tail ? (
								<>
									{" · "}
									{subtitle.restarting ? (
										<span className="bad-t">{subtitle.tail}</span>
									) : (
										subtitle.tail
									)}
								</>
							) : null}
						</>
					}
					primary={
						<Button variant="primary" icon="plus" asChild>
							<NavLink href="/docker/new">New stack</NavLink>
						</Button>
					}
					actions={[
						...(features.tunnel
							? [
									{
										label: "Public addresses",
										icon: "globe" as const,
										onSelect: () => setUrls(true),
									},
								]
							: []),
						{
							label: "Pull image",
							icon: "download" as const,
							href: "/docker/images?pull=1",
						},
					]}
				/>
			)}
			{ownPills || (host === null && features.tunnel && wide) ? (
				<div className="dkr-subrow">
					{ownPills ? (
						<SubNav
							active={section}
							counts={{
								stacks: data.stacks.length,
								containers: containerCount,
								images: images.data?.length,
								volumes: volumes.data?.length,
								networks: networks.data?.length,
							}}
						/>
					) : null}
					{host === null && features.tunnel && wide ? (
						<TunnelChip count={publicCount} onOpen={() => setUrls(true)} />
					) : null}
				</div>
			) : null}
			{features.tunnel && !wide && section === "stacks" ? (
				<div className="dkr-tchip-row">
					<TunnelChip count={publicCount} onOpen={() => setUrls(true)} />
				</div>
			) : null}
			<NoBuildContext.Provider value={setNoBuildOn}>
				{children}
			</NoBuildContext.Provider>
			{features.tunnel && urls ? (
				<PublicUrlsDialog open onOpenChange={setUrls} stacks={data.stacks} />
			) : null}
		</DockerDataContext.Provider>
	);
}
