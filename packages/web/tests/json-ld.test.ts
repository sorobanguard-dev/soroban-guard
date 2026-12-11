import { describe, expect, it } from "vitest";
import { jsonLd } from "../src/data/json-ld.ts";

describe("jsonLd", () => {
	// The JSON goes inside a <script> element, where `</script>` in any
	// string value would end the element and turn the rest into markup.
	it("cannot close its script element", () => {
		const text = jsonLd({ name: "a</script><script>alert(1)</script>" });
		expect(text).not.toContain("<");
		expect(JSON.parse(text)).toEqual({
			name: "a</script><script>alert(1)</script>",
		});
	});
});
