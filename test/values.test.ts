import { describe, expect, test } from "bun:test";
import { coerceArgs, coerceValue, parseInteger } from "../src/values.ts";

describe("parseInteger", () => {
	test.each([
		["123", 123n],
		["-5", -5n],
		["0x1f", 31n],
		["1_000", 1000n],
		["1e18", 10n ** 18n],
		["1.5e3", 1500n],
		["1.5 ether", 15n * 10n ** 17n],
		["2 gwei", 2n * 10n ** 9n],
		["1.0", 1n],
		[".5 ether", 5n * 10n ** 17n],
		[42, 42n],
	] as const)("%p → %p", (input, want) => {
		expect(parseInteger(input)).toBe(want);
	});

	test.each(["", "1.5", "abc", "1 foo", "1e1000", "0x"])("rejects %p", (input) => {
		expect(() => parseInteger(input)).toThrow();
	});
});

describe("coerceValue", () => {
	const p = (type: string, extra = {}) => ({ name: "v", type, ...extra }) as never;

	test("address: checksums lowercase, rejects bad checksum", () => {
		expect(coerceValue(p("address"), "0x4e59b44847b379578588920ca78fbf26c0b4956c")).toBe(
			"0x4e59b44847b379578588920cA78FbF26c0B4956C",
		);
		expect(() => coerceValue(p("address"), "0x4E59b44847b379578588920cA78FbF26c0B4956C")).toThrow(/checksum/);
		expect(() => coerceValue(p("address"), "0x1234")).toThrow(/not an address/);
	});

	test("integers are range-checked", () => {
		expect(coerceValue(p("uint8"), "255")).toBe(255n);
		expect(() => coerceValue(p("uint8"), "256")).toThrow(/out of range/);
		expect(() => coerceValue(p("uint256"), "-1")).toThrow(/out of range/);
		expect(coerceValue(p("int8"), "-128")).toBe(-128n);
	});

	test("bytesN length", () => {
		expect(coerceValue(p("bytes2"), "0xABCD")).toBe("0xabcd");
		expect(() => coerceValue(p("bytes2"), "0xab")).toThrow(/expected 2 bytes/);
		expect(() => coerceValue(p("bytes"), "0xabc")).toThrow(/even/);
	});

	test("arrays, fixed arrays, tuples (array or object form)", () => {
		const tuple = p("tuple", {
			components: [
				{ name: "a", type: "address" },
				{ name: "b", type: "uint96" },
				{ name: "c", type: "bytes32[]" },
			],
		});
		const zero = "0x" + "00".repeat(32);
		const want = ["0x0000000000000000000000000000000000000001", 7n, [zero]];
		expect(coerceValue(tuple, { a: "0x0000000000000000000000000000000000000001", b: "7", c: [zero] })).toEqual(want);
		expect(coerceValue(tuple, ["0x0000000000000000000000000000000000000001", 7, [zero]])).toEqual(want);
		expect(() => coerceValue(p("uint8[2]"), ["1"])).toThrow(/expected 2 items/);
		expect(() => coerceValue(tuple, { a: "0x0000000000000000000000000000000000000001", b: "x", c: [] })).toThrow(/v\.b/);
	});

	test("coerceArgs checks arity", () => {
		expect(() => coerceArgs([{ name: "a", type: "uint256" }], [])).toThrow(/expected 1 argument/);
	});
});
