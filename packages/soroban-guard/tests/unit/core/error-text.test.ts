import { describe, expect, it } from "vitest";
import { errorText, redactSecretSeeds } from "../../../src/core/error-text.ts";

describe("redactSecretSeeds", () => {
	const seed = `S${"A".repeat(55)}`;

	it("replaces a seed wherever it appears", () => {
		expect(redactSecretSeeds(`key ${seed} rejected`)).toBe(
			"key <redacted secret key> rejected",
		);
		expect(redactSecretSeeds(`${seed} ${seed}`)).toBe(
			"<redacted secret key> <redacted secret key>",
		);
	});

	it("replaces a seed next to punctuation, as in a flag, path or quote", () => {
		expect(redactSecretSeeds(`--${seed}`)).toBe("--<redacted secret key>");
		expect(redactSecretSeeds(`https://rpc/${seed}/x`)).toBe(
			"https://rpc/<redacted secret key>/x",
		);
		expect(redactSecretSeeds(`"${seed}"`)).toBe('"<redacted secret key>"');
	});

	// A 69-character muxed address can hold `S` plus 55 base32 characters
	// inside it; cutting that out would corrupt the address in a report.
	it("leaves a longer base32 run such as a muxed address whole", () => {
		const muxed =
			"MD7X7DKSDSIEW65NAKKU3YYVJVTNYJNRBWS7HFYSSWA2FQYVPFDEOAAAAAAAAAAAAFAPQ";
		expect(redactSecretSeeds(`to ${muxed}`)).toBe(`to ${muxed}`);
		expect(redactSecretSeeds(`A${seed}`)).toBe(`A${seed}`);
	});

	it("leaves contract and account addresses alone", () => {
		const contract = `C${"A".repeat(55)}`;
		const account = `G${"A".repeat(55)}`;
		expect(redactSecretSeeds(`${contract} ${account}`)).toBe(
			`${contract} ${account}`,
		);
	});
});

describe("errorText", () => {
	it("gives an Error's message unchanged", () => {
		expect(errorText(new Error("RPC down"))).toBe("RPC down");
		expect(errorText(new TypeError("fetch failed"))).toBe("fetch failed");
	});

	// The SDK rejects with JSON-RPC error objects; String() on one gives
	// "[object Object]" and loses the reason.
	it("reads the message and code of a plain error object", () => {
		expect(errorText({ code: -32600, message: "invalid key" })).toBe(
			"invalid key (code -32600)",
		);
		expect(errorText({ code: 404, message: "not found" })).toBe(
			"not found (code 404)",
		);
		expect(errorText({ message: "no code" })).toBe("no code");
	});

	// Values can carry request data (headers, a keyed endpoint), so an object
	// without a message is described by its field names, never its contents.
	it("names the fields of an object with no message without printing values", () => {
		const rejected = {
			status: 401,
			config: {
				url: "https://rpc.example/KEY-123",
				headers: { auth: "KEY-456" },
			},
		};
		const text = errorText(rejected);
		expect(text).toBe(
			"an error object with no message (fields: status, config)",
		);
		expect(text).not.toContain("KEY");
		expect(errorText({})).toBe("an error object with no message");
		const wide = Object.fromEntries(
			["a", "b", "c", "d", "e", "f", "g"].map((k) => [k, 1]),
		);
		expect(errorText(wide)).toBe(
			"an error object with no message (fields: a, b, c, d, e, and 2 more)",
		);
	});

	it("never throws, even when reading the error throws", () => {
		const hostile = {
			get message(): string {
				throw new Error("getter exploded");
			},
		};
		expect(errorText(hostile)).toBe("an error whose details could not be read");
		const cyclic: Record<string, unknown> = {};
		cyclic.self = cyclic;
		expect(errorText(cyclic)).toBe(
			"an error object with no message (fields: self)",
		);
	});

	it("stringifies primitives", () => {
		expect(errorText("string failure")).toBe("string failure");
		expect(errorText(undefined)).toBe("undefined");
	});
});
