import { ANONYMOUS_VOLUME } from "@neo/shared";
import { Banner } from "@/components/ui/banner";
import { Skeleton } from "@/components/ui/empty";
import { RadioCards } from "@/components/ui/fields";
import { formatBytes, formatDateTime } from "../../shell/format";
import { isPart, sortedPoints, whatOptions } from "../model";
import type { StepProps } from "../types";

const CONSISTENCY = {
	"agent-frozen": "frozen through the guest agent",
	"crash-consistent": "crash-consistent",
	"per-disk": "each disk at its own moment",
	stopped: "stopped",
} as const;

/** Step 1: which backup. The list is the real restore points of the repository; it is blocked, with the reason, while the share is down. */
export function BackupStep({ item, draft, update, ctx }: StepProps) {
	const points = sortedPoints(ctx.points);
	const gone =
		draft.pointId !== null &&
		!ctx.pointsPending &&
		!points.some((p) => p.pointId === draft.pointId);
	return (
		<div className="stack-12">
			{gone && !ctx.pointsError ? (
				<Banner
					kind="warn"
					title="The backup you had chosen is not there any more"
				>
					Choose another one. neod takes none by itself.
				</Banner>
			) : null}
			{ctx.blocker ? (
				<Banner kind="error" title="Restore is not possible now">
					{ctx.blocker}
				</Banner>
			) : null}
			{ctx.pointsError ? (
				<Banner kind="error" title="Could not read the restore points">
					{ctx.pointsError}
				</Banner>
			) : null}
			{ctx.pointsPending ? (
				<Skeleton lines={3} />
			) : points.length === 0 && !ctx.pointsError ? (
				<Banner kind="info" title="No restore points">
					{item.name} has not been backed up yet.
				</Banner>
			) : (
				<>
					<p className="bk-q">Which backup?</p>
					<RadioCards
						name="bk-restore-point"
						value={draft.pointId ?? ""}
						onValueChange={(pointId) => {
							// which parts there are to pick goes by the backup: one it lacks starts at the whole again. An unnamed volume
							// always does: its random name says nothing about the other backup's
							const next = points.find((p) => p.pointId === pointId);
							const { what } = draft;
							const picked = JSON.stringify(what);
							const stale =
								isPart(what) &&
								what.kind !== "paths" &&
								((what.kind === "volume" && ANONYMOUS_VOLUME.test(what.name)) ||
									!whatOptions(item, ctx.config, ctx.paths, next).some(
										(o) => JSON.stringify(o.what) === picked,
									));
							// what was said for one part is not said for the whole, nor for a backup chosen after the other one went
							update(
								stale
									? {
											pointId,
											what: { kind: "whole" },
											mode: "copy",
											confirm: "",
										}
									: gone
										? { pointId, confirm: "" }
										: { pointId },
							);
						}}
						options={points.map((p) => ({
							value: p.pointId,
							title: formatDateTime(p.at, ctx.zone),
							desc: [
								p.note ? `“${p.note}”` : null,
								p.bytes !== null ? formatBytes(p.bytes) : null,
								p.consistency
									? (CONSISTENCY[p.consistency] ?? p.consistency)
									: null,
								p.verifiedAt ? "verified" : null,
								p.folder ? "saved as a plain folder" : null,
							]
								.filter(Boolean)
								.join(" · "),
							disabled: ctx.blocker !== null,
						}))}
					/>
				</>
			)}
		</div>
	);
}
