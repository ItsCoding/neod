import type { SleepSettings, SleepWakePolicy } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Field, Input, Select, Switch, Textarea } from "@/components/ui/fields";
import { Kv } from "@/components/ui/kv";
import { Segmented } from "@/components/ui/segmented";
import { messageOf } from "@/features/docker/useStacks";
import { formatShortDate, formatTime } from "@/lib/format";
import { useHostInfo } from "@/lib/host";
import { trpcClient } from "@/lib/trpc";
import { useKeepMounted } from "@/lib/window";

const DEFAULTS: SleepSettings = {
	idleMinutes: 30,
	mode: "stop",
	readyPath: "/",
	readyTimeout: 120,
	ignorePaths: ["/health", "/healthz", "/metrics"],
	policies: {},
};
const IDLE = [
	{ value: "10", label: "10 minutes" },
	{ value: "30", label: "30 minutes" },
	{ value: "60", label: "1 hour" },
	{ value: "180", label: "3 hours" },
];
const POLICIES: { value: SleepWakePolicy; label: string }[] = [
	{ value: "auto", label: "Wakes it" },
	{ value: "browser", label: "Only a browser visit wakes it" },
	{ value: "click", label: "Visitors are asked to start it" },
	{ value: "never", label: "Never wakes it" },
];
/** Why an awake stack does not fall asleep, besides requests, a terminal and Keep awake. */
const STAYS_AWAKE = {
	log: "The gateway's access log is not reporting, so neod cannot tell whether anybody uses it.",
	job: "A job of the stack is running.",
	network:
		"Its containers moved more than 64 KB in the last 5 minutes, traffic between them included (an app and its database may keep each other awake).",
	cpu: "It used more than 5 % of a core in the last 5 minutes.",
	measuring:
		"neod does not have 5 minutes of readings of its traffic and CPU yet.",
} as const;
const TIERS = {
	public: "Public",
	"public-access": "Cloudflare Access",
	lan: "LAN",
	tailnet: "Tailscale",
	owner: "Wake now",
	automation: "Automation",
	idle: "Idle",
	outside: "Outside neod",
} as const;

const count = (n: number, one: string, many = `${one}s`) =>
	`${n} ${n === 1 ? one : many}`;

/** The "Sleep when idle" card of a stack (scale-to-zero spec 9). */
export function SleepCard({ name }: { name: string }) {
	const api = trpcClient.stacks.sleep;
	const timeZone = useHostInfo().data?.timeZone;
	const query = useQuery({
		queryKey: ["stacks", "sleep", name],
		queryFn: () => api.get.query({ name }),
		refetchInterval: (q) =>
			["waking", "sleeping"].includes(q.state.data?.status?.state ?? "")
				? 1500
				: 15_000,
	});
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	/** The text fields while they differ from what is saved. */
	const [text, setText] = useState<{
		readyPath: string;
		readyTimeout: string;
		ignorePaths: string;
	} | null>(null);
	// the fields are on the card only while it is switched on
	useKeepMounted(text !== null && query.data?.enabled === true);

	if (query.isLoadingError)
		return (
			<Banner kind="error" title="Could not read the sleep settings">
				{messageOf(query.error, "Try again.")}
			</Banner>
		);
	const view = query.data;
	// no neo gateway on this host: nothing to offer
	if (!view) return null;
	const { status, urls, history, reason, directPort, enabled } = view;
	const settings = view.settings ?? DEFAULTS;

	const run = async (work: () => Promise<unknown>) => {
		setBusy(true);
		setError("");
		try {
			await work();
			await query.refetch();
			return true;
		} catch (e) {
			setError(messageOf(e, "Could not change sleep when idle."));
			return false;
		} finally {
			setBusy(false);
		}
	};
	const save = (next: SleepSettings | null) =>
		run(() => api.save.mutate({ name, settings: next }));
	const change = (patch: Partial<SleepSettings>) =>
		void save({ ...settings, ...patch });
	const command = (what: "sleep" | "wake" | "keep") =>
		void run(() => api.command.mutate({ name, command: what }));

	const moving = status?.state === "sleeping" || status?.state === "waking";
	const locked = busy || moving;
	const fields = text ?? {
		readyPath: settings.readyPath,
		readyTimeout: String(settings.readyTimeout),
		ignorePaths: settings.ignorePaths.join("\n"),
	};
	const edit = (patch: Partial<typeof fields>) =>
		setText({ ...fields, ...patch });
	const open = urls.filter((u) => u.open);

	return (
		<Card
			title="Sleep when idle"
			subtitle="Frees memory and CPU when nothing uses the stack. A visit to one of its URLs starts it again."
		>
			<div className="stack-16">
				<Switch
					label="Sleep when idle"
					checked={enabled}
					disabled={locked || (!enabled && !!reason)}
					onChange={(e) => void save(e.target.checked ? settings : null)}
				/>
				{reason ? <p className="dim">{reason}</p> : null}
				{view.problem ? (
					<Banner kind="error" title="Sleep when idle cannot work right now">
						{view.problem}
					</Banner>
				) : null}
				{error ? (
					<Banner kind="error" title="Could not update sleep when idle">
						{error}
					</Banner>
				) : null}
				{enabled || !reason ? (
					<Banner kind="warn" title="Before you let it sleep">
						<p>
							Background jobs stop with it. Keep shared databases, workers and
							scheduled jobs in a stack that stays awake.
						</p>
						{open.length > 0 ? (
							<p>
								Public without Cloudflare Access: bots and scanners will wake
								it. The wake history shows how often.
							</p>
						) : null}
						{directPort !== null ? (
							<p>Direct port :{directPort} won't wake it. Use a URL.</p>
						) : null}
						{settings.mode === "pause" ? (
							<p>Pause keeps all memory in use; only CPU is saved.</p>
						) : null}
					</Banner>
				) : null}

				{enabled && status ? (
					<>
						<div role="status" aria-label="Sleep state">
							<b>
								{
									{
										awake: "Running",
										sleeping: "Going to sleep",
										asleep: "Asleep",
										waking: "Waking…",
										stopped: "Stopped by hand: it does not wake on its own",
									}[status.state]
								}
							</b>
							{status.active ? " · in use" : ""}
							{status.keepUntil > Date.now()
								? ` · kept awake until ${formatTime(status.keepUntil, timeZone)}`
								: ""}
						</div>
						{status.staysAwake ? (
							<p className="dim">
								Stays awake: {STAYS_AWAKE[status.staysAwake]}
							</p>
						) : null}
						{status.lastError ? (
							<Banner kind="error" title="The last try failed">
								{status.lastError}
							</Banner>
						) : null}
						{status.wakingTooOften ? (
							<Banner kind="warn" title="Waking too often">
								Further wakes are refused for now: is something polling it?
							</Banner>
						) : null}
						{status.state !== "stopped" ? (
							<div className="row wrap-f g8">
								{status.state === "asleep" ? (
									<Button disabled={locked} onClick={() => command("wake")}>
										Wake now
									</Button>
								) : (
									<Button
										disabled={locked || status.active}
										onClick={() => command("sleep")}
									>
										Sleep now
									</Button>
								)}
								<Button disabled={locked} onClick={() => command("keep")}>
									Keep awake for 1 hour
								</Button>
							</div>
						) : null}

						<Field
							label="Sleep after"
							htmlFor="sleep-idle"
							help="Time without requests, open connections, terminals, network traffic or CPU work."
						>
							<Select
								id="sleep-idle"
								options={IDLE}
								disabled={locked}
								value={String(settings.idleMinutes)}
								onChange={(e) =>
									change({
										idleMinutes: Number(
											e.target.value,
										) as SleepSettings["idleMinutes"],
									})
								}
							/>
						</Field>
						<Field
							label="While asleep"
							help="Stop frees the memory and takes as long as the app needs to start. Pause wakes at once."
						>
							<Segmented
								label="While asleep"
								options={[
									{ value: "stop", label: "Stop" },
									{ value: "pause", label: "Pause" },
								]}
								value={settings.mode}
								onValueChange={(mode) => {
									if (!locked && mode !== settings.mode)
										change({ mode: mode as SleepSettings["mode"] });
								}}
							/>
						</Field>
						{urls.map((url) => (
							<Field
								key={url.slot}
								label={url.host}
								htmlFor={`sleep-${url.slot}`}
							>
								<Select
									id={`sleep-${url.slot}`}
									options={POLICIES}
									disabled={locked}
									value={settings.policies[url.slot] ?? "auto"}
									onChange={(e) =>
										change({
											policies: {
												...settings.policies,
												[url.slot]: e.target.value as SleepWakePolicy,
											},
										})
									}
								/>
							</Field>
						))}
						<details>
							<summary>Startup and monitoring</summary>
							<div className="stack-16">
								<Field
									label="Readiness path"
									htmlFor="sleep-path"
									help="The app counts as started when this answers. On / any answer but 502, 503 and 504 counts; another path must answer 2xx or 3xx."
								>
									<Input
										id="sleep-path"
										mono
										value={fields.readyPath}
										onChange={(e) => edit({ readyPath: e.target.value })}
									/>
								</Field>
								<Field
									label="Readiness timeout (seconds)"
									htmlFor="sleep-timeout"
									help="5 to 600."
								>
									<Input
										id="sleep-timeout"
										inputMode="numeric"
										value={fields.readyTimeout}
										onChange={(e) => edit({ readyTimeout: e.target.value })}
									/>
								</Field>
								<Field
									label="Ignored paths"
									htmlFor="sleep-ignore"
									help="One exact path per line, for monitors: it neither wakes the stack nor keeps it awake."
								>
									<Textarea
										id="sleep-ignore"
										mono
										value={fields.ignorePaths}
										onChange={(e) => edit({ ignorePaths: e.target.value })}
									/>
								</Field>
								{text ? (
									<div className="row wrap-f g8">
										<Button
											variant="primary"
											disabled={locked}
											onClick={() =>
												void save({
													...settings,
													readyPath: text.readyPath.trim(),
													readyTimeout: Number(text.readyTimeout),
													ignorePaths: text.ignorePaths
														.split("\n")
														.map((line) => line.trim())
														.filter(Boolean),
												}).then((ok) => ok && setText(null))
											}
										>
											Save
										</Button>
										<Button disabled={locked} onClick={() => setText(null)}>
											Discard
										</Button>
									</div>
								) : null}
							</div>
						</details>
					</>
				) : null}

				{history.days.length > 0 ? (
					<details>
						<summary>Wake history (30 days)</summary>
						<Kv
							compact
							items={[
								...(history.typicalMs === null
									? []
									: [
											{
												k: "Typical wake",
												value: `${Math.max(1, Math.round(history.typicalMs / 1000))} s`,
											},
										]),
								{
									k: "Woken by",
									value: Object.entries(history.tiers)
										.map(
											([tier, n]) =>
												`${TIERS[tier as keyof typeof TIERS]} ${n}`,
										)
										.join(" · "),
								},
								...history.days.map((day) => ({
									k: formatShortDate(day.at, timeZone),
									value: [
										count(day.wakes, "wake"),
										...(day.failed ? [`${day.failed} failed`] : []),
										...(day.refused ? [`${day.refused} refused`] : []),
									].join(" · "),
								})),
							]}
						/>
					</details>
				) : null}
			</div>
		</Card>
	);
}
