import { PriceSetting } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { ChangedMeanwhile } from "@/components/ui/changed-meanwhile";
import { Skeleton } from "@/components/ui/empty";
import { Field, Input } from "@/components/ui/fields";
import { FormFooter } from "@/components/ui/form-footer";
import { SectionHead } from "@/components/ui/page-header";
import { RetryButton } from "@/components/ui/retry-button";
import { useToast } from "@/components/ui/toast";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { errorText } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { typedSince, useMovedOn } from "@/lib/use-following";
import { PRICE_KEY, usePrice } from "./usePrice";

type Parsed =
	| { ok: true; perKwh: number; currency: string }
	| { ok: false; perKwh?: string; currency?: string };

/** The typed price and currency as a `PriceSetting` value, or what is wrong with each field. */
export function parsePrice(priceText: string, currencyText: string): Parsed {
	const problems: { perKwh?: string; currency?: string } = {};
	const typed = priceText.trim().replace(",", ".");
	const perKwh = /^\d+(\.\d{1,4})?$/.test(typed) ? Number(typed) : Number.NaN;
	if (Number.isNaN(perKwh))
		problems.perKwh = "Type a price like 0.30 (up to four decimals).";
	else if (perKwh > 100) problems.perKwh = "Choose between 0 and 100.";
	const currency = currencyText.trim();
	if (!PriceSetting.safeParse({ perKwh: 0, currency }).success)
		problems.currency =
			"Use 1 to 5 characters without spaces, like EUR, € or ct.";
	if (problems.perKwh || problems.currency) return { ok: false, ...problems };
	return { ok: true, perKwh, currency };
}

/**
 * Hardware settings: the price of a kilowatt hour. The Hardware tab turns the energy of the CPU package into a cost with it
 * (it says the cost covers the CPU package only, not the machine at the wall). Without a price there is no cost line. Needs a
 * signed-in session to change; every change is audited. A text form: one Save in the footer (design rule 9).
 */
export function PriceCard() {
	const query = usePrice();
	const queryClient = useQueryClient();
	const toast = useToast();
	const retryAfterConfirm = useRetryAfterConfirm();
	const [draft, setDraft] = useState<{ price?: string; currency?: string }>({});
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string>();

	const stored = query.data ?? null;
	const priceText = draft.price ?? (stored ? String(stored.perKwh) : "");
	const currencyText = draft.currency ?? stored?.currency ?? "";
	const parsed = parsePrice(priceText, currencyText);
	// untouched fields show no complaint; Save just waits
	const touched = draft.price !== undefined || draft.currency !== undefined;
	const moved = useMovedOn(query.data, touched);
	const dirtyCount =
		(draft.price !== undefined && draft.price !== String(stored?.perKwh ?? "")
			? 1
			: 0) +
		(draft.currency !== undefined && draft.currency !== (stored?.currency ?? "")
			? 1
			: 0);

	const save = async (next: PriceSetting, done: string) => {
		setSaving(true);
		setError(undefined);
		try {
			const saved = await retryAfterConfirm(() =>
				trpcClient.settings.activity.price.set.mutate(next),
			);
			queryClient.setQueryData(PRICE_KEY, saved);
			setDraft((now) => typedSince(now, draft));
			moved.saved(saved);
			toast(done, { kind: "success" });
		} catch (cause) {
			setError(errorText(cause));
		} finally {
			setSaving(false);
		}
	};

	return (
		<section id="hw-settings" aria-label="Hardware settings">
			<SectionHead
				title="Hardware settings"
				desc="With a price per kWh the Hardware tab shows what the CPU's energy costs. It counts the CPU package only, not the machine at the wall."
			/>
			<div className="card card-b">
				{query.isPending ? (
					<Skeleton kind="rows" lines={2} />
				) : query.isLoadingError ? (
					<Banner
						kind="error"
						title="Could not read the price"
						action={
							<RetryButton
								loading={query.isFetching}
								onClick={() => void query.refetch()}
							/>
						}
					>
						{errorText(query.error)}
					</Banner>
				) : (
					<>
						<Field
							label="Price per kWh"
							htmlFor="activity-price"
							error={touched && !parsed.ok ? parsed.perKwh : undefined}
							help="From 0 to 100, for example 0.30. To show no cost, use Remove price."
						>
							<Input
								id="activity-price"
								type="text"
								inputMode="decimal"
								autoComplete="off"
								value={priceText}
								onChange={(e) =>
									setDraft((d) => ({ ...d, price: e.target.value }))
								}
							/>
						</Field>
						<Field
							label="Currency label"
							htmlFor="activity-currency"
							error={touched && !parsed.ok ? parsed.currency : undefined}
							help="Up to 5 characters, shown next to the amounts."
						>
							<Input
								id="activity-currency"
								type="text"
								autoComplete="off"
								maxLength={5}
								value={currencyText}
								onChange={(e) =>
									setDraft((d) => ({ ...d, currency: e.target.value }))
								}
							/>
						</Field>
						{error ? (
							<p role="alert" className="text-sm text-bad">
								{error}
							</p>
						) : null}
						{stored ? (
							<div className="row g8">
								<Button
									disabled={saving}
									onClick={() => void save(null, "Price removed")}
								>
									Remove price
								</Button>
							</div>
						) : null}
						<ChangedMeanwhile
							show={moved.movedOn && dirtyCount > 0 && !saving}
							onLoad={() => setDraft({})}
						/>
						<FormFooter
							dirtyCount={dirtyCount}
							saving={saving}
							disabledReason={
								parsed.ok
									? undefined
									: "Fix the price and the currency label first."
							}
							onDiscard={() => {
								setDraft({});
								setError(undefined);
							}}
							onSave={() =>
								parsed.ok
									? void save(
											{ perKwh: parsed.perKwh, currency: parsed.currency },
											"Price saved",
										)
									: undefined
							}
						/>
					</>
				)}
			</div>
		</section>
	);
}
