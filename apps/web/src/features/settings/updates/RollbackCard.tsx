import type { NeoUpdateState } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Checkbox } from "@/components/ui/fields";
import { Kv } from "@/components/ui/kv";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { trpcClient } from "@/lib/trpc";
import { neoUpdateKey } from "./neoUpdateQueries";

/** The way back: the release this one replaced, with the typed version and, when needed, the database copy. */
export function RollbackCard({
	data,
	rollback,
}: {
	data: NeoUpdateState;
	rollback: NonNullable<NeoUpdateState["rollback"]>;
}) {
	const queryClient = useQueryClient();
	const retryAfterConfirm = useRetryAfterConfirm();
	const [withDb, setWithDb] = useState(false);
	const [confirming, setConfirming] = useState(false);
	const needsCopy = rollback.needsDatabaseCopy;
	const copyMissing = needsCopy && rollback.dbCopy === null;
	const restore = needsCopy || withDb;

	const run = async () => {
		await retryAfterConfirm(() =>
			trpcClient.neoUpdate.rollback.mutate({
				confirm: rollback.version,
				restoreDatabase: restore,
			}),
		);
		await queryClient.invalidateQueries({ queryKey: neoUpdateKey });
	};

	return (
		<Card
			title={`Roll back to ${rollback.version}`}
			subtitle="Switches neod back to the release it replaced, without uploading anything."
			footer={
				<Button
					variant="danger"
					disabled={copyMissing || rollback.refused !== undefined}
					onClick={() => setConfirming(true)}
				>
					{`Roll back to ${rollback.version}…`}
				</Button>
			}
		>
			<Kv
				items={[
					{ k: "Goes back to", value: rollback.version, mono: true },
					{
						k: "Its database migrations",
						value: `${rollback.migrations} (running: ${data.runningMigrations})`,
					},
					{
						k: "Database copy",
						value: rollback.dbCopy ?? "None",
						mono: rollback.dbCopy !== null,
					},
				]}
			/>
			{rollback.refused ? (
				<div className="mt12">
					<Banner kind="warn" title="Not while things are on a data disk">
						{`${rollback.refused}.`}
					</Banner>
				</div>
			) : null}
			{needsCopy ? (
				<div className="mt12">
					<Banner
						kind="warn"
						title="That release cannot read the current database"
					>
						{copyMissing
							? "It has fewer migrations than the database and the copy made before the update is gone, so neod cannot roll back by itself. The Rollback section of /opt/neo/current/install/README.md on the host says how to do it by hand."
							: "It has fewer migrations than the database, so the rollback puts the copy made before the update back. Everything neod saved since the update is lost; a copy of the current database is kept first."}
					</Banner>
				</div>
			) : rollback.dbCopy ? (
				<div className="mt12">
					<Checkbox
						label="Also put the database copy back"
						desc="Only needed if the newer release changed data the old one mishandles. Everything saved since the update is lost; a copy of the current database is kept first."
						checked={withDb}
						onChange={(event) => setWithDb(event.target.checked)}
					/>
				</div>
			) : null}
			<ConfirmDialog
				open={confirming}
				onOpenChange={setConfirming}
				title={`Roll back to ${rollback.version}?`}
				danger
				confirmLabel="Roll back neod"
				confirmText={rollback.version}
				message={
					<>
						neod stops, points back at {rollback.version}
						{restore ? ", restores the database copy" : ""} and starts again.
						{restore
							? " Everybody is signed out, API tokens end and guests are switched off; each browser has to be approved again on the server."
							: ""}{" "}
						This page reconnects. Machines, containers and terminal sessions
						keep running. Type the version to confirm.
					</>
				}
				onConfirm={run}
			/>
		</Card>
	);
}
