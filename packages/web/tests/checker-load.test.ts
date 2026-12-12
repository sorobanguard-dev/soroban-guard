import { describe, expect, it, vi } from "vitest";
import {
	checkerLoad,
	checkerLoadFailureMessage,
} from "../src/scripts/checker-load.ts";

/** A promise the test settles by hand, so a click can land mid-load. */
function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

describe("checkerLoad", () => {
	it("loads once and shares the module with later callers", async () => {
		const loadModule = vi.fn(async () => ({ checker: true }));
		const loader = checkerLoad(loadModule, vi.fn());

		const first = loader.load();
		const second = loader.load();
		await expect(first).resolves.toEqual({ checker: true });
		await expect(second).resolves.toEqual({ checker: true });
		await loader.load();

		expect(loadModule).toHaveBeenCalledOnce();
		expect(loader.ready).toBe(true);
	});

	it("replays a click held while the checker loads, then lets clicks through", async () => {
		const pending = deferred<{ checker: true }>();
		const loader = checkerLoad(
			vi.fn(() => pending.promise),
			vi.fn(),
		);
		const button = { click: vi.fn() };
		const event = {
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
		};

		loader.heldClick(button, event);
		expect(event.preventDefault).toHaveBeenCalledOnce();
		expect(event.stopPropagation).toHaveBeenCalledOnce();
		expect(button.click).not.toHaveBeenCalled();

		pending.resolve({ checker: true });
		await loader.load();
		expect(button.click).toHaveBeenCalledOnce();

		const later = { preventDefault: vi.fn(), stopPropagation: vi.fn() };
		loader.heldClick(button, later);
		expect(later.preventDefault).not.toHaveBeenCalled();
		expect(button.click).toHaveBeenCalledOnce();
	});

	it("leaves a click with no button alone", () => {
		const loadModule = vi.fn(async () => ({}));
		const loader = checkerLoad(loadModule, vi.fn());
		const event = { preventDefault: vi.fn(), stopPropagation: vi.fn() };

		loader.heldClick(null, event);

		expect(event.preventDefault).not.toHaveBeenCalled();
		expect(loadModule).not.toHaveBeenCalled();
	});

	it("reports a failed load and does not replay the held click", async () => {
		const pending = deferred<{ checker: true }>();
		const reportFailure = vi.fn();
		const loader = checkerLoad(
			vi.fn(() => pending.promise),
			reportFailure,
		);
		const button = { click: vi.fn() };
		const failure = new Error("Failed to fetch");

		loader.heldClick(button, {
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
		});
		pending.reject(failure);
		await vi.waitFor(() => expect(reportFailure).toHaveBeenCalledWith(failure));

		expect(button.click).not.toHaveBeenCalled();
		expect(loader.ready).toBe(false);
	});

	it("retries after a failure instead of caching it", async () => {
		const failure = new Error("Failed to fetch");
		const loadModule = vi
			.fn()
			.mockRejectedValueOnce(failure)
			.mockResolvedValue({ checker: true });
		const reportFailure = vi.fn();
		const loader = checkerLoad(loadModule, reportFailure);

		await expect(loader.load()).rejects.toBe(failure);
		expect(reportFailure).toHaveBeenCalledWith(failure);
		expect(loader.ready).toBe(false);

		await expect(loader.load()).resolves.toEqual({ checker: true });
		expect(loadModule).toHaveBeenCalledTimes(2);
		expect(loader.ready).toBe(true);
	});

	it("preloads without throwing, and a later preload retries", async () => {
		const failure = new Error("Failed to fetch");
		const loadModule = vi
			.fn()
			.mockRejectedValueOnce(failure)
			.mockResolvedValue({ checker: true });
		const reportFailure = vi.fn();
		const loader = checkerLoad(loadModule, reportFailure);

		loader.preload();
		await vi.waitFor(() => expect(reportFailure).toHaveBeenCalledWith(failure));
		expect(loader.ready).toBe(false);

		loader.preload();
		await vi.waitFor(() => expect(loadModule).toHaveBeenCalledTimes(2));
		await loader.load();
		expect(loader.ready).toBe(true);
	});
});

describe("checkerLoadFailureMessage", () => {
	it("names a missing part of the page when an element is missing", () => {
		expect(
			checkerLoadFailureMessage(new Error("missing element: #rows")),
		).toContain("part of the page is missing");
	});

	it("blames the connection for anything else", () => {
		expect(checkerLoadFailureMessage(new Error("Failed to fetch"))).toContain(
			"Check your connection",
		);
		expect(checkerLoadFailureMessage("offline")).toContain(
			"Check your connection",
		);
	});
});
