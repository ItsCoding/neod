import type {
	JournalSourceId,
	OpsServiceId,
	OpsServiceList,
	OpsServiceState,
	OpsServiceView,
} from "@neo/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { NavLink } from "@/components/shell/nav";
import { Badge, type BadgeKind } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/empty";
import { useToast } from "@/components/ui/toast";
import { useViewLevel } from "@/features/access/FullAccessOnly";
import { momentText } from "@/features/diskuse/format";
import { errorText } from "@/lib/errors";
import { formatBytes, formatTime } from "@/lib/format";
import { useHostInfo } from "@/lib/host";
import { trpcClient } from "@/lib/trpc";
import { formatUptime } from "../about/ServerCard";
import { boxHref, type SettingsBox } from "../boxes/useSettingsBox";
import { Restarting } from "../datetime/restart";
import { NEEDS_FULL } from "./PowerDialog";
import { servicesKey, useServices } from "./queries";

const STATE: Record<OpsServiceState, { kind: BadgeKind; word: string }> = {
	healthy: { kind: "success", word: "Running" },
	degraded: { kind: "warn", word: "Has problems" },
	down: { kind: "error", word: "Not running" },
	restarting: { kind: "info", word: "Restarting" },
	off: { kind: "neutral", word: "Switched off" },
	unknown: { kind: "neutral", word: "Not known" },
};

/** What of the log a row's "Show log" opens; null where nothing is written. */
const SOURCE: Record<OpsServiceId, JournalSourceId | null> = {
	neo: "neo",
	helper: "helper",
	caddy: "caddy",
	"dns-lan": "dns",
	"dns-ts": "dns",
	cloudflared: "cloudflared",
	tailscaled: "tailscaled",
	files: "sharing",
	drop: "sharing",
	"signin-public": "sharing",
	memory: "sharing",
	link: null,
	docker: "docker",
	libvirt: "vms",
	"docker-firewall": "updates",
};

/** Not neod's own: they are shown, and seen to in their app. */
const ALSO: ReadonlySet<OpsServiceId> = new Set([
	"docker",
	"libvirt",
	"docker-firewall",
]);

/** How long a restart that went well is still told of. */
const TOLD_MS = 60 * 60_000;

function LastRestart({ service }: { service: OpsServiceView }) {
	const timeZone = useHostInfo().data?.timeZone;
	const { last } = service;
	if (!last || last.finishedAt === null) return null;
	const when = momentText(last.finishedAt, timeZone);
	if (last.state === "failed")
		return (
			<span className="pw-svc-bad">
				The restart {when} did not work. {last.message}
			</span>
		);
	if (Date.now() - last.finishedAt > TOLD_MS) return null;
	return <span>Restarted {when}</span>;
}

function Row({
	service,
	box,
	onRestart,
}: {
	service: OpsServiceView;
	box: SettingsBox;
	onRestart: (service: OpsServiceView) => void;
}) {
	const viewOnly = useViewLevel("settings");
	const { kind, word } = STATE[service.state];
	const source = SOURCE[service.id];
	const running =
		service.since === null || service.state === "restarting"
			? null
			: `For ${formatUptime(Math.max(0, (Date.now() - service.since) / 1000))}`;
	const memory =
		service.memoryBytes === null
			? null
			: `${formatBytes(service.memoryBytes)} of memory`;
	const facts = [running, memory].filter(Boolean).join(" · ");
	return (
		<li className="pw-svc" aria-label={service.label}>
			<div className="pw-svc-t">
				<b>{service.label}</b>
				<span>{service.hint}</span>
				{service.detail ? (
					<span className={service.state === "down" ? "pw-svc-bad" : undefined}>
						{service.detail}
					</span>
				) : facts ? (
					<span>{facts}</span>
				) : null}
				<LastRestart service={service} />
			</div>
			<div className="pw-svc-s">
				<Badge kind={kind} dot>
					{word}
				</Badge>
			</div>
			<div className="pw-svc-a">
				{source && !viewOnly ? (
					<Button variant="ghost" size="sm" asChild>
						<NavLink
							href={boxHref("/settings/logs", box.id, { source })}
							aria-label={`Show log of ${service.label}`}
						>
							Show log
						</NavLink>
					</Button>
				) : null}
				{service.restart ? (
					<Button
						size="sm"
						aria-label={`Restart ${service.label}`}
						loading={service.state === "restarting"}
						disabledReason={
							viewOnly ? NEEDS_FULL : (service.restart.blocked ?? undefined)
						}
						onClick={() => onRestart(service)}
					>
						Restart…
					</Button>
				) : null}
			</div>
		</li>
	);
}

/** The rows of a card, with what stands above them while the computer or the connection to neod is away. */
function Rows({
	box,
	which,
	onRestart = () => {},
}: {
	box: SettingsBox;
	which: (service: OpsServiceView) => boolean;
	onRestart?: (service: OpsServiceView) => void;
}) {
	const { data, error, isPending, refetch } = useServices(box.id);
	if (isPending)
		return (
			<div className="card-b">
				<Skeleton kind="rows" lines={3} />
			</div>
		);
	if (!data)
		return (
			<div className="card-b">
				<Banner
					kind="error"
					title="The services could not be read"
					action={
						<Button size="sm" onClick={() => void refetch()}>
							Try again
						</Button>
					}
				>
					{errorText(error)}
				</Banner>
			</div>
		);
	const rows = data.services.filter(which);
	return (
		<>
			{data.away || error ? (
				<div className="card-b">
					<Banner kind="warn" title={data.away ?? "No connection to neod"}>
						{data.at === null
							? null
							: `This is what was seen at ${formatTime(data.at)}.`}
					</Banner>
				</div>
			) : null}
			{rows.length === 0 ? (
				<p className="card-b dim">Nothing is known of them yet.</p>
			) : (
				<ul className={data.away ? "pw-svcs is-away" : "pw-svcs"}>
					{rows.map((service) => (
						<Row
							key={service.id}
							service={service}
							box={box}
							onRestart={onRestart}
						/>
					))}
				</ul>
			)}
		</>
	);
}

/** Settings > Power & services: neod's own services with their state, and a restart for each that can have one. */
export function ServicesCard({ box }: { box: SettingsBox }) {
	const queryClient = useQueryClient();
	const toast = useToast();
	const query = useServices(box.id);
	const [asking, setAsking] = useState<OpsServiceView>();
	/** `running.id` of the neod that goes away, and the restart that was asked for. */
	const [own, setOwn] = useState<{ replaces: string; id: string }>();
	const key = servicesKey(box.id);

	const restart = useMutation({
		mutationFn: async (service: OpsServiceView) => {
			const before =
				service.id === "neo" ? await trpcClient.host.time.get.query() : null;
			const asked = await trpcClient.ops.services.restart.mutate({
				box: box.id,
				service: service.id,
			});
			if (before) setOwn({ replaces: before.running.id, id: asked.id });
			// "Restarting" at once; the next reading says the same
			queryClient.setQueryData<OpsServiceList>(
				key,
				(list) =>
					list && {
						...list,
						services: list.services.map((s) =>
							s.id === service.id ? { ...s, state: "restarting" as const } : s,
						),
					},
			);
		},
	});

	async function isBack(id: string) {
		setOwn(undefined);
		void queryClient.invalidateQueries();
		const result = await trpcClient.ops.services.restartResult
			.query({ id })
			.catch(() => null);
		if (result?.state === "failed")
			toast("neod is back, but the restart did not go as planned", {
				kind: "warn",
				sub: result.message ?? undefined,
			});
		else toast("neod is back", { kind: "success" });
	}

	return (
		<Card
			title={box.own ? "neod's services" : `neod's services on ${box.name}`}
			flush
			actions={
				<div className="pw-checked">
					{query.data?.at ? (
						<span className="dim t12">
							Checked at {formatTime(query.data.at, undefined, true)}
						</span>
					) : null}
					<Button
						variant="ghost"
						size="sm"
						iconOnly
						icon="refresh"
						aria-label="Check the services again"
						loading={query.isRefetching}
						onClick={() => void query.refetch()}
					/>
				</div>
			}
		>
			<Rows box={box} which={(s) => !ALSO.has(s.id)} onRestart={setAsking} />
			{asking?.restart ? (
				<ConfirmDialog
					open
					title={`Restart ${asking.label}?`}
					message={asking.restart.effect}
					confirmLabel="Restart"
					onConfirm={() => restart.mutateAsync(asking)}
					onOpenChange={(open) => {
						if (!open) setAsking(undefined);
					}}
				/>
			) : null}
			{own ? (
				<Restarting
					replaces={own.replaces}
					onBack={() => void isBack(own.id)}
				/>
			) : null}
		</Card>
	);
}

/** Docker and the machines' service: only looked at here. */
export function AlsoHereCard({ box }: { box: SettingsBox }) {
	const { data } = useServices(box.id);
	if (!data?.services.some((s) => ALSO.has(s.id))) return null;
	return (
		<Card
			title={box.own ? "Also on this server" : `Also on ${box.name}`}
			flush
			footer={
				<span className="pw-note dim t12">
					These are not restarted from here, because that would stop your apps
					or machines. See <NavLink href="/docker">Docker</NavLink> and{" "}
					<NavLink href="/machines">Machines</NavLink>.
				</span>
			}
		>
			<Rows box={box} which={(s) => ALSO.has(s.id)} />
		</Card>
	);
}
