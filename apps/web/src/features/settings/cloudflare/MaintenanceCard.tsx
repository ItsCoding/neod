import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { useToast } from "@/components/ui/toast";
import { trpcClient } from "@/lib/trpc";
import { errorText } from "../format";
import { refreshCloudflare } from "./queries";

/** Use these when the tunnel will not connect or Cloudflare changed something on their side. */
export function MaintenanceCard({ configured }: { configured: boolean }) {
	const queryClient = useQueryClient();
	const toast = useToast();
	const [busy, setBusy] = useState<"recheck" | "reconcile">();
	const [error, setError] = useState<string>();

	const run = async (kind: "recheck" | "reconcile") => {
		setBusy(kind);
		setError(undefined);
		try {
			if (kind === "recheck") await trpcClient.cloudflare.recheck.mutate();
			else await trpcClient.cloudflare.reconcile.mutate();
			await refreshCloudflare(queryClient);
			toast(kind === "recheck" ? "Token checked again" : "Reconciled", {
				kind: "success",
			});
		} catch (cause) {
			setError(errorText(cause));
		} finally {
			setBusy(undefined);
		}
	};

	return (
		<section aria-label="Maintenance">
			<Card
				title="Maintenance"
				subtitle="neod checks all of this every few minutes by itself."
			>
				<div className="stack-16">
					<div className="switch-row">
						<div>
							<div className="t">Check the token again</div>
							<div className="d">
								Asks Cloudflare which permissions the saved token has now.
							</div>
						</div>
						<Button
							icon="shield"
							disabled={!configured}
							loading={busy === "recheck"}
							onClick={() => void run("recheck")}
						>
							Check token
						</Button>
					</div>
					<div className="switch-row">
						<div>
							<div className="t">Reconcile now</div>
							<div className="d">
								Puts the tunnel's hostnames, DNS records and Access applications
								back to what neod holds.
							</div>
						</div>
						<Button
							icon="refresh"
							disabled={!configured}
							loading={busy === "reconcile"}
							onClick={() => void run("reconcile")}
						>
							Reconcile now
						</Button>
					</div>
					{error ? (
						<p role="alert" className="text-sm text-bad">
							{error}
						</p>
					) : null}
				</div>
			</Card>
		</section>
	);
}
