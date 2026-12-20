/**
 * iOS suspends a backgrounded web app and drops its WebSockets (native UI spec 6). `cb` runs when the page is back: after
 * `visibilitychange` to visible, and on `pageshow` of a page restored from the back/forward cache. Returns the remover.
 */
export function onResume(cb: () => void): () => void {
	const onVisibility = () => {
		if (document.visibilityState === "visible") cb();
	};
	const onShow = (event: PageTransitionEvent) => {
		if (event.persisted) cb();
	};
	document.addEventListener("visibilitychange", onVisibility);
	window.addEventListener("pageshow", onShow);
	return () => {
		document.removeEventListener("visibilitychange", onVisibility);
		window.removeEventListener("pageshow", onShow);
	};
}
