/**
 * The load state behind `checker-loader.ts`: one shared attempt at fetching
 * the checker module, a click held back until it lands, and a failure that
 * clears the attempt so the next try can fetch again.
 *
 * Kept apart from the loader script, which touches the DOM on import, so
 * this logic can be tested with a stand-in for the download.
 */
export function checkerLoad<T>(
	loadModule: () => Promise<T>,
	reportFailure: (error: unknown) => void,
) {
	let loading: Promise<T> | null = null;
	let ready = false;

	/*
	 * A failed download clears the cached promise, so a later call can try
	 * again. The failure is reported through `reportFailure` before the
	 * rejection reaches callers, which have their own handling for it.
	 */
	function load(): Promise<T> {
		loading ??= loadModule().then(
			(module) => {
				ready = true;
				return module;
			},
			(error: unknown) => {
				loading = null;
				reportFailure(error);
				throw error;
			},
		);
		return loading;
	}

	return {
		load,
		/** Start loading; a failure is already reported by `load`. */
		preload(): void {
			load().catch(() => undefined);
		},
		/** Whether the checker module has loaded. */
		get ready(): boolean {
			return ready;
		},
		/**
		 * Hold a click that lands before the module has loaded, then replay
		 * it on the button it hit. A click with no button, or after the
		 * module is ready, is left for the browser to act on directly.
		 */
		heldClick(
			button: { click(): void } | null | undefined,
			event: { preventDefault(): void; stopPropagation(): void },
		): void {
			if (ready || button === null || button === undefined) {
				return;
			}
			event.preventDefault();
			event.stopPropagation();
			// On failure the report already explains; nothing to replay.
			load().then(
				() => button.click(),
				() => undefined,
			);
		},
	};
}

/**
 * What a failed checker load says on the page. A missing element is a
 * markup bug, and blaming the connection would send the visitor to fix
 * the wrong thing; anything else is usually the download itself.
 */
export function checkerLoadFailureMessage(error: unknown): string {
	const missing =
		error instanceof Error && error.message.startsWith("missing element:");
	// A retry can work after a transient failure, but a browser may cache
	// a failed module import for its URL, so both messages offer a reload.
	return missing
		? "The checker could not start: part of the page is missing. Reload after the site is updated."
		: "The checker could not load. Check your connection and reload the page.";
}
