import { type HostTimeView, OLDER_HELPER_TEXT } from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useState } from "react";
import { Icon } from "@/components/icons";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { ChangedMeanwhile } from "@/components/ui/changed-meanwhile";
import { Dialog } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/empty";
import { Switch } from "@/components/ui/fields";
import { SectionHead } from "@/components/ui/page-header";
import { RetryButton } from "@/components/ui/retry-button";
import { useToast } from "@/components/ui/toast";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { reconnectLive, trpcClient } from "@/lib/trpc";
import { useMovedOn } from "@/lib/use-following";
import { useInFrontInterval } from "@/lib/visible-interval";
import { errorText } from "../format";
import { SettingsHead } from "../SettingsHead";
import { DateFormatCard } from "./DateFormatCard";
import { HostNameCard } from "./HostNameCard";
import { Restarting } from "./restart";
import { useSavedWithoutRestart } from "./saved";
import { HOST_TIME_KEY, type Restart, type Time } from "./types";
import { ZonePicker } from "./ZonePicker";
import {
	apartText,
	browserZone,
	deviceZoneIn,
	offsetLabel,
	sameZone,
	zoneDate,
	zoneTime,
} from "./zones";
import "../settings.css";
import "./datetime.css";

const ZONES_KEY = ["host", "timezones"] as const;
/** Two-factor codes and certificates stop working well beyond this. */
const SKEW_MS = 2 * 60_000;

const withOffset = (view: HostTimeView, asked: number): Time => ({
	...view,
	offset: view.now - (asked + Date.now()) / 2,
});

async function readTime(): Promise<Time> {
	const asked = Date.now();
	return withOffset(await trpcClient.host.time.get.query(), asked);
}

const firstLabel = (name: string) => name.split(".")[0]?.toLowerCase();

/** The server was renamed all the way and neod did not restart since. */
const underOldName = (time: HostTimeView) =>
	time.renameUnfinished === null &&
	firstLabel(time.running.hostName) !== firstLabel(time.hostName);

/** `Date.now()`, again every second. */
function useSecond(): number {
	const [now, setNow] = useState(Date.now);
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(timer);
	}, []);
	return now;
}

function TimeZoneCard({
	time,
	now,
	blocked,
	onRestart,
}: {
	time: Time;
	now: number;
	blocked: boolean;
	onRestart: (restart: Restart) => void;
}) {
	const toast = useToast();
	const savedWithoutRestart = useSavedWithoutRestart();
	const retryAfterConfirm = useRetryAfterConfirm();
	const labelId = useId();
	const zones = useQuery({
		queryKey: ZONES_KEY,
		queryFn: () => trpcClient.host.timezones.query(),
		staleTime: Number.POSITIVE_INFINITY,
	});
	// null: the zone of the host, also after it changed
	const [picked, setPicked] = useState<string | null>(null);
	const [asking, setAsking] = useState(false);
	const [saving, setSaving] = useState(false);
	const zone = picked ?? time.zone;
	const changed = zone !== time.zone;
	const moved = useMovedOn(time.zone, picked !== null);
	const device = deviceZoneIn(browserZone(), zones.data ?? []);
	const differs = device !== null && !sameZone(device, zone);
	const host = now + time.offset;

	const save = async () => {
		setSaving(true);
		try {
			const { replaces, notRestarted } = await retryAfterConfirm(
				() => trpcClient.host.timezone.set.mutate({ zone }),
				{ summary: [`Time zone: ${time.zone} to ${zone}`] },
			);
			if (notRestarted === undefined) {
				setPicked(null);
				onRestart({ replaces, done: `Time zone is now ${zone}` });
			} else {
				await savedWithoutRestart(notRestarted);
				setPicked(null);
			}
		} catch (cause) {
			toast("The time zone was not changed", {
				kind: "error",
				sub: errorText(cause),
			});
		} finally {
			setSaving(false);
			setAsking(false);
		}
	};

	return (
		<section aria-label="Time zone">
			<SectionHead
				title="Time zone"
				desc="Schedules and reports use it."
				actions={
					<Button
						size="sm"
						variant="primary"
						disabled={blocked || !changed || saving}
						onClick={() => setAsking(true)}
					>
						Save
					</Button>
				}
			/>
			<div className="card card-b dt-form">
				<div className="field">
					<span className="label" id={labelId}>
						Time zone
					</span>
					<ZonePicker
						value={zone}
						zones={zones.data ?? []}
						at={host}
						disabled={blocked || !zones.data}
						onChange={setPicked}
						labelledBy={labelId}
					/>
					<div className="help">
						The host's own list. Search by typing a city.
					</div>
				</div>
				<ChangedMeanwhile
					show={moved.movedOn && changed && !saving}
					onLoad={() => setPicked(null)}
				/>
				{zones.isError ? (
					<Banner
						kind="error"
						title="Could not read the host's time zones"
						action={<RetryButton onClick={() => void zones.refetch()} />}
					>
						{errorText(zones.error)}
					</Banner>
				) : null}
				<div className="dt-now">
					<span className="dim">Now on the host</span>
					<b className="mono">{zoneDate(zone, host)}</b>
					<span className="dim">{offsetLabel(zone, host)}</span>
				</div>
				{differs ? (
					<div className="dt-dev">
						<Icon name="smartphone" />
						<span>
							This device is on <b>{device}</b>.
						</span>
						<Button
							size="sm"
							disabled={blocked}
							onClick={() => setPicked(device)}
						>
							Use this device's zone
						</Button>
					</div>
				) : null}
				<p className="set-note">
					Backup, update and report schedules keep their local times, so the
					moment they run in UTC changes.
				</p>
			</div>
			<Dialog
				open={asking}
				onOpenChange={setAsking}
				title="Change the time zone?"
				subtitle={`${time.zone} to ${zone}`}
				icon="clock"
				footer={
					<>
						<Button onClick={() => setAsking(false)}>Cancel</Button>
						<Button
							variant="primary"
							loading={saving}
							onClick={() => void save()}
						>
							Change and restart
						</Button>
					</>
				}
			>
				<ul className="dt-list">
					<li>
						neod restarts, which takes about 10 seconds. Terminal sessions keep
						running.
					</li>
					<li>
						Schedules keep their local times. A backup or check whose time has
						just passed in the new zone runs once, a few minutes after the
						restart.
					</li>
					<li>
						Auto-update runs then only if the new local time is inside its
						window and it has not run within its interval.
					</li>
				</ul>
				<p className="set-note">You may be asked for your password.</p>
			</Dialog>
		</section>
	);
}

function ClockCard({
	time,
	now,
	blocked,
}: {
	time: Time;
	now: number;
	blocked: boolean;
}) {
	const toast = useToast();
	const queryClient = useQueryClient();
	const [switching, setSwitching] = useState(false);
	const { supported, enabled, synchronized } = time.ntp;
	const apart = -time.offset;
	const off = Math.abs(apart) > SKEW_MS;

	const set = async (on: boolean) => {
		setSwitching(true);
		try {
			await trpcClient.host.ntp.set.mutate({ enabled: on });
			await queryClient.invalidateQueries({ queryKey: HOST_TIME_KEY });
		} catch (cause) {
			toast("Automatic time was not changed", {
				kind: "error",
				sub: errorText(cause),
			});
		} finally {
			setSwitching(false);
		}
	};

	return (
		<section aria-label="Clock">
			<SectionHead
				title="Clock"
				desc="Two-factor codes and certificates need a correct clock."
			/>
			<div className="card card-b dt-form">
				<Switch
					label="Set the clock automatically (NTP)"
					checked={enabled}
					disabled={blocked || !supported || switching}
					onChange={(event) => void set(event.target.checked)}
				/>
				<p className="set-note">
					{supported
						? "Turned off, the clock drifts. Two-factor codes stop working once it is about half a minute off."
						: "This host has no time service, so it cannot set its clock by itself."}
				</p>
				<div className="dt-clocks">
					<div>
						<span className="dim">Host</span>
						<b className="mono">{zoneTime(time.zone, now + time.offset)}</b>
						<span className={synchronized ? "dt-ok" : "dt-warn"}>
							<i
								className={synchronized ? "dot" : "dot dot-warn"}
								aria-hidden="true"
							/>
							{synchronized ? "Synchronised" : "Not synchronised"}
						</span>
					</div>
					<div>
						<span className="dim">This device</span>
						<b className="mono">{zoneTime(time.zone, now)}</b>
						<span className={off ? "dt-warn" : "dim"}>{apartText(apart)}</span>
					</div>
				</div>
				<p className="set-note">Both times are shown in the host's zone.</p>
				{off ? (
					<Banner kind="warn" title="The clocks differ by more than 2 minutes">
						Two-factor codes and certificates need a correct clock.{" "}
						{enabled
							? "Check the clock of this device."
							: "Turn automatic time on, or check the clock of this device."}
					</Banner>
				) : null}
			</div>
		</section>
	);
}

/**
 * Settings > Date, time & name: the name of the server, its time zone and its clock. Reading needs no root; a change goes
 * through one narrow operation of neo-helper, and a new zone restarts neod.
 */
export function DateTimePage() {
	const queryClient = useQueryClient();
	const toast = useToast();
	const interval = useInFrontInterval(30_000, HOST_TIME_KEY);
	const [restart, setRestart] = useState<Restart | null>(null);
	// the rename this page has just made, until it is dismissed
	const [renamed, setRenamed] = useState<Restart["renamed"]>(undefined);
	const time = useQuery({
		queryKey: HOST_TIME_KEY,
		queryFn: readTime,
		// the restart asks by itself
		enabled: restart === null,
		refetchInterval: restart === null ? interval : false,
		retry: false,
	});
	const now = useSecond();
	const data = time.data;
	const blocked = data?.helper !== "ready" || restart !== null;

	const back = async (view: HostTimeView, asked: Restart) => {
		queryClient.setQueryData(HOST_TIME_KEY, withOffset(view, Date.now()));
		// the live socket went with the old process
		await reconnectLive();
		await queryClient.invalidateQueries();
		setRestart(null);
		setRenamed(asked.renamed);
		toast(asked.done, {
			kind: "success",
			...(asked.sub ? { sub: asked.sub } : {}),
		});
	};

	return (
		<div className="set">
			<SettingsHead current="datetime" />
			{data?.helper === "down" ? (
				<Banner
					kind="warn"
					title="The root helper does not answer"
					action={<RetryButton onClick={() => void time.refetch()} />}
				>
					Changing the name, the time zone or the clock needs it. Reading still
					works.
				</Banner>
			) : null}
			{data?.helper === "old" ? (
				<Banner kind="warn" title={OLDER_HELPER_TEXT} />
			) : null}
			{renamed ? (
				<Banner
					kind="success"
					title={`This server is now called ${renamed.name}`}
					action={
						<Button size="sm" onClick={() => setRenamed(undefined)}>
							Dismiss
						</Button>
					}
				>
					Open neod at{" "}
					{renamed.addresses.map((address, at) => (
						<span key={address}>
							{at > 0 ? " or " : ""}
							<code>{address}</code>
						</span>
					))}
					. Your network may need a while to learn the new name.
				</Banner>
			) : null}
			{data && !data.zoneUsable ? (
				<Banner kind="warn" title={`neod cannot use the zone ${data.zone}`}>
					Schedules run in UTC until you pick another zone below.
				</Banner>
			) : null}
			{data && restart === null && data.zone !== data.running.zone ? (
				<Banner kind="info" title={`neod still runs with ${data.running.zone}`}>
					It takes {data.zone} when it restarts. On the server:{" "}
					<code>sudo systemctl restart neo</code>
				</Banner>
			) : null}
			{data && restart === null && underOldName(data) ? (
				<Banner
					kind="info"
					title={`neod still runs under the name ${data.running.hostName}`}
				>
					It takes {data.hostName} when it restarts. On the server:{" "}
					<code>sudo systemctl restart neo</code>
				</Banner>
			) : null}
			{time.isError && !data ? (
				<Banner
					kind="error"
					title="Could not read the date and time"
					action={<RetryButton onClick={() => void time.refetch()} />}
				>
					{errorText(time.error)}
				</Banner>
			) : !data ? (
				<Skeleton kind="rows" lines={6} />
			) : null}
			<div className="set-sections">
				{data ? (
					<>
						<HostNameCard
							time={data}
							blocked={blocked}
							onRestart={setRestart}
						/>
						<TimeZoneCard
							time={data}
							now={now}
							blocked={blocked}
							onRestart={setRestart}
						/>
						<ClockCard time={data} now={now} blocked={blocked} />
					</>
				) : null}
				<DateFormatCard now={now + (data?.offset ?? 0)} zone={data?.zone} />
			</div>
			{restart ? (
				<Restarting
					replaces={restart.replaces}
					onBack={(view) => void back(view, restart)}
				/>
			) : null}
		</div>
	);
}
