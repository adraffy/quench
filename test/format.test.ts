import { expect, test } from "bun:test";
import { compilerLabel, fmtGwei, fmtNative, fmtUnits } from "../ui/lib/format.ts";

const eth = (s: string) => {
	const [w, f = ""] = s.split(".");
	return BigInt(w! + f.padEnd(18, "0"));
};

test.each([
	["0", "0"],
	["0.00001", "<0.0001"],
	["0.0001", "0.0001"],
	["0.00012345", "0.0001"],
	["0.00015", "0.0002"],
	["0.1234", "0.1234"],
	["0.12345", "0.1235"],
	["1.234", "1.234"],
	["1.2345", "1.235"],
	["2", "2.000"],
	["12.34", "12.34"],
	["123.4", "123.4"],
	["1234.5", "1,235"],
	["9.9999", "10.00"],
	["123456", "123,456"],
])("%s Ξ → %s", (input, want) => {
	expect(fmtUnits(eth(input), 18)).toBe(want);
});

test("fmtNative uses Ξ for ETH and the symbol otherwise", () => {
	expect(fmtNative(eth("0.000636"), "ETH")).toBe("0.0006 Ξ");
	expect(fmtNative(eth("1.5"), "POL")).toBe("1.500 POL");
	expect(fmtNative(10n ** 9n, "ETH")).toBe("<0.0001 Ξ");
});

test("fmtGwei", () => {
	expect(fmtGwei(2_000_000_000n)).toBe("2.000");
	expect(fmtGwei(12_345_678n)).toBe("0.0123");
	expect(fmtGwei(112_345_000_000n)).toBe("112.3");
});

test("compilerLabel", () => {
	expect(compilerLabel("0.8.38+commit.1835d247")).toBe("solc 0.8.38");
	expect(compilerLabel("0.8.39+commit.a849fe3d.solar.0.3.1")).toBe("Solar 0.3.1");
});
