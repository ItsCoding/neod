import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/fields";
import { SectionHead } from "@/components/ui/page-header";
import { useToast } from "@/components/ui/toast";
import { errorText } from "@/features/settings/format";
import { trpcClient } from "@/lib/trpc";

export const VM_POOL_KEY = ["machines", "storage"] as const;
export const RESERVE_MIN = 5;
export const RESERVE_MAX = 50;

/** The typed text as a whole percent, or the reason it is not one. */
export function parseReserve(
	text: string,
): { ok: true; value: number } | { ok: false; reason: string } {
	const trimmed = text.trim();
	if (!/^\d+$/.test(trimmed))
		return { ok: false, reason: "Type a whole number of percent." };
	const value = Number(trimmed);
	if (value < RESERVE_MIN || value > RESERVE_MAX)
		return {
			ok: false,
			reason: `Choose between ${RESERVE_MIN} and ${RESERVE_MAX} percent.`,
		};
	return { ok: true, value };
}

/**
 * Settings > Storage: the share of the VM pool kept free. A new machine or a bigger disk that would leave less than
 * this free is refused by the server, so the reserve is there for snapshots and growing disks.
 */
export function VmPoolReserveCard() {
	const queryClient = useQueryClient();
	const toast = useToast();
	const query = useQuery({
		queryKey: VM_POOL_KEY,
		queryFn: () => trpcClient.machines.storage.get.query(),
	});
	const [draft, setDraft] = useState<string>();
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string>();

	const current = query.data?.reservePercent;
	const text = draft ?? (current === undefined ? "" : String(current));
	const parsed = parseReserve(text);
	const changed =
		current !== undefined && parsed.ok && parsed.value !== current;

	const save = async () => {
		if (!parsed.ok) return;
		setSaving(true);
		setError(undefined);
		try {
			const next = await trpcClient.machines.storage.set.mutate({
				reservePercent: parsed.value,
			});
			queryClient.setQueryData(VM_POOL_KEY, next);
			setDraft(undefined);
			toast("Machine storage reserve saved", { kind: "success" });
		} catch (cause) {
			setError(errorText(cause));
		} finally {
			setSaving(false);
		}
	};

	return (
		<section aria-label="Machine storage reserve">
			<SectionHead
				title="Machine storage reserve"
				desc="The part of the machine storage pool neod keeps free. New machines and bigger disks are refused when they would leave less than this share free, so snapshots and growing disks still have room."
			/>
			<div className="card card-b">
				{query.isError ? (
					<Banner kind="error" title="Could not read the reserve">
						{errorText(query.error)}
					</Banner>
				) : null}
				<Field
					label="Share of the pool kept free (percent)"
					htmlFor="vm-pool-reserve"
					help={
						parsed.ok
							? `${RESERVE_MIN} to ${RESERVE_MAX} percent. The default is 10 percent.`
							: parsed.reason
					}
				>
					<Input
						id="vm-pool-reserve"
						type="text"
						inputMode="numeric"
						autoComplete="off"
						disabled={query.isPending}
						value={text}
						onChange={(event) => setDraft(event.target.value)}
					/>
				</Field>
				{error ? (
					<p role="alert" className="text-sm text-bad">
						{error}
					</p>
				) : null}
				<Button
					variant="primary"
					loading={saving}
					disabled={saving || !changed}
					onClick={() => void save()}
				>
					Save
				</Button>
			</div>
		</section>
	);
}
