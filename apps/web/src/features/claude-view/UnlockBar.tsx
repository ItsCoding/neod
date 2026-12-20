import { useEffect, useState } from "react";
import { Icon } from "@/components/icons";
import { Button } from "@/components/ui/button";

/** Minutes left of an unlock, rounded up, never below 1 while it lasts. */
export function minutesLeft(armedUntil: number, now: number): number {
	return Math.max(1, Math.ceil((armedUntil - now) / 60_000));
}

/**
 * Sending into Claude Code is locked until the owner unlocks it, for ten minutes at a time (and takes the password once). The bar
 * says which it is now and offers the other.
 */
export function UnlockBar({
	armedUntil,
	onArm,
	onLock,
	waiting = 0,
	onCancelWaiting,
}: {
	armedUntil: number | null;
	onArm(): void;
	onLock(): void;
	/** Messages of this sign-in that still wait (queued, or held while Claude works). */
	waiting?: number;
	/** Takes them all back; needs no unlock, taking something back is never dangerous. */
	onCancelWaiting?(): void;
}) {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		if (armedUntil === null) return;
		setNow(Date.now());
		const timer = setInterval(() => setNow(Date.now()), 15_000);
		return () => clearInterval(timer);
	}, [armedUntil]);

	if (armedUntil === null)
		return (
			<div className="cv-unlock is-locked">
				<Icon name="lock" />
				<span className="grow">Sending is locked.</span>
				{waiting > 0 && onCancelWaiting ? (
					<Button size="sm" variant="ghost" onClick={onCancelWaiting}>
						Cancel what waits ({waiting})
					</Button>
				) : null}
				<Button size="sm" variant="secondary" icon="unlock" onClick={onArm}>
					Unlock for 10 minutes
				</Button>
			</div>
		);
	const left = minutesLeft(armedUntil, now);
	return (
		<div className="cv-unlock is-open">
			<Icon name="unlock" />
			<span className="grow">Unlocked, {left} min left</span>
			<Button size="sm" variant="ghost" icon="lock" onClick={onLock}>
				Lock
			</Button>
		</div>
	);
}
