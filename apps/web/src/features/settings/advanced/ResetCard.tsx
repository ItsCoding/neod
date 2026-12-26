import type { ResetArea, ResetAreaId } from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { ChangedMeanwhile } from "@/components/ui/changed-meanwhile";
import { Skeleton } from "@/components/ui/empty";
import { Checkbox } from "@/components/ui/fields";
import { SectionHead } from "@/components/ui/page-header";
import { useViewLevel } from "@/features/access/FullAccessOnly";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { neoCode } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { useMovedOn } from "@/lib/use-following";
import { errorText } from "../format";

export const resetPreviewKey = ["settings", "reset"] as const;

const WHAT_STAYS =
	"What stays: your data and files, accounts, passwords, passkeys, two-factor and sign-in methods, keys and tokens, " +
	"backups with their places and schedules, shares, names and Cloudflare.";

/** The lines as the password dialog lists them: what lets in more comes first and says so there too. */
function toConfirm(areas: readonly ResetArea[]): string[] {
	const lines = areas.flatMap((area) => area.lines);
	return [
		...lines.filter((l) => l.wider).map((l) => `Lets in more: ${l.text}`),
		...lines.filter((l) => !l.wider).map((l) => l.text),
	];
}

function Area({
	area,
	ticked,
	onTick,
}: {
	area: ResetArea;
	ticked: boolean;
	onTick: (on: boolean) => void;
}) {
	const nothing = area.lines.length === 0;
	return (
		<li>
			<Checkbox
				label={area.label}
				desc={`Back to: ${area.goesTo}`}
				checked={ticked}
				disabled={nothing || area.refusal !== null}
				onChange={(event) => onTick(event.target.checked)}
			/>
			{area.refusal ? (
				<p className="adv-sub adv-refused">{area.refusal}</p>
			) : nothing ? (
				<p className="adv-note adv-sub">Already at its defaults.</p>
			) : null}
			{ticked ? (
				<ul className="adv-changes" aria-label={`Changes to ${area.label}`}>
					{area.lines.map((line) => (
						<li key={line.text}>
							<span>{line.text}</span>
							{line.wider ? <Badge kind="warn">lets in more</Badge> : null}
						</li>
					))}
				</ul>
			) : null}
		</li>
	);
}

/**
 * Settings > Advanced: Reset settings. The server says what each area would change; the ticked ones are sent back with the
 * lines that were shown, so nothing is reset that was not on screen. It asks for the password or a passkey.
 */
export function ResetCard() {
	const queryClient = useQueryClient();
	const viewOnly = useViewLevel("settings");
	const retryAfterConfirm = useRetryAfterConfirm();
	const preview = useQuery({
		queryKey: resetPreviewKey,
		queryFn: () => trpcClient.settings.reset.preview.query(),
		retry: false,
		// what would change must be what is stored now
		refetchOnMount: "always",
	});
	/** The ticks that differ from how the list opens. */
	const [ticks, setTicks] = useState<Partial<Record<ResetAreaId, boolean>>>({});
	const [busy, setBusy] = useState(false);
	/** The server's own sentence for why it did not reset. */
	const [refused, setRefused] = useState<string>();
	/** A reset whose answer does not say what happened. */
	const [unknown, setUnknown] = useState(false);
	const [done, setDone] = useState<string[]>();

	const areas = preview.data?.areas;
	/** Ticks are held against the list as it was: another device can change it under them. */
	const moved = useMovedOn(
		areas?.map(({ id, lines, refusal, seen }) => ({
			id,
			lines,
			refusal,
			seen,
		})),
		Object.keys(ticks).length > 0,
	);
	const picked = (areas ?? []).filter(
		(area) =>
			area.lines.length > 0 &&
			area.refusal === null &&
			(ticks[area.id] ?? area.ticked),
	);
	const shown = picked.flatMap((area) => area.lines.map((line) => line.text));
	const wider = picked.some((area) => area.lines.some((line) => line.wider));

	const reason = viewOnly
		? "Needs full access to Settings."
		: unknown
			? // the list may be of before a reset that was made
				"Look again first."
			: areas?.every((area) => area.lines.length === 0 && !area.refusal)
				? "Nothing to change: these settings are at their defaults."
				: picked.length === 0
					? "Tick what to reset."
					: undefined;

	/** Reads everything again; the question stays while the list cannot be read. */
	const lookAgain = async () => {
		if ((await preview.refetch()).isError) return;
		setUnknown(false);
		await queryClient.invalidateQueries();
	};

	const run = async () => {
		setBusy(true);
		setRefused(undefined);
		setUnknown(false);
		setDone(undefined);
		try {
			const seen = picked.flatMap((area) => (area.seen ? [area.seen] : []));
			const input = {
				areas: picked.map((area) => area.id),
				shown,
				...(seen.length ? { seen } : {}),
			};
			const result = await retryAfterConfirm(
				() => trpcClient.settings.reset.run.mutate(input),
				{ summary: toConfirm(picked) },
			);
			setDone(result.changed);
			setTicks({});
			// any page may show one of the settings that just changed
			await queryClient.invalidateQueries();
		} catch (cause) {
			if (!(cause instanceof ConfirmCancelledError)) {
				// a refusal of neod's own comes before anything is written; anything else may have come after
				const code = neoCode(cause);
				if (code && code !== "INTERNAL") {
					setRefused(errorText(cause));
					await preview.refetch();
				} else setUnknown(true);
			}
		} finally {
			setBusy(false);
		}
	};

	return (
		<section aria-label="Reset settings">
			<SectionHead
				title="Reset settings"
				desc="Puts the ticked settings back to how neod ships them. It changes settings only and deletes nothing."
			/>
			{!areas ? (
				preview.isError ? (
					<Banner kind="info" title="Not available">
						{errorText(preview.error)}
					</Banner>
				) : (
					<Skeleton kind="rows" lines={4} />
				)
			) : (
				<div className="card card-b adv-reset">
					<ul className="adv-areas">
						{areas.map((area) => (
							<Area
								key={area.id}
								area={area}
								ticked={picked.includes(area)}
								onTick={(on) => {
									setDone(undefined);
									setTicks((before) => ({ ...before, [area.id]: on }));
								}}
							/>
						))}
					</ul>
					<p className="adv-note">{WHAT_STAYS}</p>
					<ChangedMeanwhile
						show={moved.movedOn && !busy}
						onLoad={() => setTicks({})}
					/>
					{wider ? (
						<Banner kind="warn" title="This lets in more than before">
							The marked changes give a network more than it has now.
						</Banner>
					) : null}
					{refused ? (
						<Banner kind="error" title="Nothing was reset">
							{refused}
						</Banner>
					) : null}
					{unknown ? (
						<Banner
							kind="warn"
							title="It is not known whether the reset was made"
							action={
								<Button size="sm" onClick={() => void lookAgain()}>
									Look again
								</Button>
							}
						>
							No clear answer came back. Look again to see what the settings are
							now.
						</Banner>
					) : null}
					{done ? (
						<Banner kind="success" title="Settings reset">
							{done.map((line) => (
								<span className="adv-done" key={line}>
									{line}
								</span>
							))}
						</Banner>
					) : null}
					<div className="adv-actions">
						<Button
							variant="danger"
							loading={busy}
							disabledReason={reason}
							onClick={() => void run()}
						>
							Reset settings
						</Button>
					</div>
				</div>
			)}
		</section>
	);
}
