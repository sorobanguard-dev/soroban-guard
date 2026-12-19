/**
 * The checker — and with it the 720 kB Stellar SDK — is fetched on first
 * interaction, not on page load.
 *
 * A static `import` would be bundled eagerly and served in a module script
 * tag. Someone who reads the page and never runs a check should not pay
 * for the SDK, so the module is pulled in when the section first scrolls
 * into view or someone reaches for a control inside it — whichever happens
 * first.
 *
 * Kept in a `.ts` module rather than inline in `Checker.astro`, so Biome
 * and `tsc` check it: neither reads a script inside an `.astro` file.
 *
 * Idempotent: `import()` caches the module, and the listeners remove
 * themselves after the first hit.
 */
import { REQUIRED_IDS } from "./checker-ids.ts";
import { checkerLoad, checkerLoadFailureMessage } from "./checker-load.ts";

const section = document.getElementById(REQUIRED_IDS.section);
if (section === null) {
	// A markup bug, not a network one: name the missing id so a rename in
	// Checker.astro can be diagnosed from the console alone. The page has
	// nothing to attach to, so there is nothing more this module can do.
	console.error(
		`soroban-guard: no #${REQUIRED_IDS.section} on this page; the checker cannot start`,
	);
}

const loader = checkerLoad(
	() => import("./checker.ts"),
	(error) => {
		// The reason goes to the console: the status line is for the
		// visitor, and without this the failure would leave no trace.
		console.error("soroban-guard: the checker failed to load", error);
		const state = document.getElementById(REQUIRED_IDS.walletState);
		if (state !== null) {
			state.textContent = checkerLoadFailureMessage(error);
			state.dataset.tone = "error";
		}
	},
);

if (section !== null) {
	/*
	 * A click that lands before the module has loaded is held, then
	 * replayed. Without this, the first press of "Connect Varial" on a
	 * cold cache went nowhere: `pointerdown` started the download, the
	 * click fired a moment later, and no handler existed yet to receive it
	 * — the button looked broken. Capture phase, so it runs before the
	 * browser acts on a submit button and reloads the page.
	 */
	section.addEventListener(
		"click",
		(event) => {
			const button = (event.target as Element | null)?.closest("button");
			loader.heldClick(button, event);
		},
		{ capture: true },
	);

	// Reaching for any control is an unambiguous intent to use it.
	for (const event of ["pointerdown", "focusin", "keydown"] as const) {
		section.addEventListener(event, () => loader.preload(), { once: true });
	}

	// Scrolling it into view means the controls are about to be usable, so
	// the module is already in flight by the time one is touched.
	if ("IntersectionObserver" in window) {
		const observer = new IntersectionObserver((entries) => {
			if (entries.some((entry) => entry.isIntersecting)) {
				observer.disconnect();
				loader.preload();
			}
		});
		observer.observe(section);
	} else {
		loader.preload();
	}
}
