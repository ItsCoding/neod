import { type ComponentType, type LazyExoticComponent, lazy } from "react";
import type { AppDef, WindowContentProps } from "./registry";

type Content = LazyExoticComponent<ComponentType<WindowContentProps>>;
const cache = new Map<string, Content>();

/**
 * The lazy content component of an app, created once per app id. A failed load is forgotten, so "Reload
 * window" in the error boundary tries the import again instead of replaying the cached rejection.
 */
export function lazyApp(app: AppDef): Content {
	const cached = cache.get(app.id);
	if (cached) return cached;
	const content = lazy(() =>
		app.load().catch((error: unknown) => {
			cache.delete(app.id);
			throw error;
		}),
	);
	cache.set(app.id, content);
	return content;
}

/** For tests: forget every cached component. */
export function resetLazyApps() {
	cache.clear();
}
