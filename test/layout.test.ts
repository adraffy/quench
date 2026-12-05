// The storage layout check before an upgrade, on hand-written solc layouts.

import { expect, test } from "bun:test";
import { compareLayouts } from "../src/layout.ts";
import type { SolcLayout, SolcType, SolcVariable } from "../src/storage.ts";

const T: Record<string, SolcType> = {
	t_address: { label: "address", numberOfBytes: "20", encoding: "inplace" },
	t_contract_IERC20: { label: "contract IERC20", numberOfBytes: "20", encoding: "inplace" },
	t_uint256: { label: "uint256", numberOfBytes: "32", encoding: "inplace" },
	t_int256: { label: "int256", numberOfBytes: "32", encoding: "inplace" },
	t_uint128: { label: "uint128", numberOfBytes: "16", encoding: "inplace" },
	t_bool: { label: "bool", numberOfBytes: "1", encoding: "inplace" },
	t_string: { label: "string", numberOfBytes: "32", encoding: "bytes" },
	t_bytes: { label: "bytes", numberOfBytes: "32", encoding: "bytes" },
	t_enum_A: { label: "enum Box.Kind", numberOfBytes: "1", encoding: "inplace" },
	t_enum_B: { label: "enum BoxV2.Kind", numberOfBytes: "1", encoding: "inplace" },
	t_gap50: { label: "uint256[50]", numberOfBytes: "1600", encoding: "inplace", base: "t_uint256" },
	t_gap49: { label: "uint256[49]", numberOfBytes: "1568", encoding: "inplace", base: "t_uint256" },
	t_arr3: { label: "uint256[3]", numberOfBytes: "96", encoding: "inplace", base: "t_uint256" },
	t_arr4: { label: "uint256[4]", numberOfBytes: "128", encoding: "inplace", base: "t_uint256" },
	t_pos: { label: "struct Box.Pos", numberOfBytes: "64", encoding: "inplace", members: [v("a", 0, "t_uint256"), v("b", 1, "t_uint256")] },
	t_pos3: { label: "struct BoxV2.Pos", numberOfBytes: "96", encoding: "inplace", members: [v("a", 0, "t_uint256"), v("b", 1, "t_uint256"), v("c", 2, "t_uint256")] },
	t_map_pos: { label: "mapping(address => struct Box.Pos)", numberOfBytes: "32", encoding: "mapping", key: "t_address", value: "t_pos" },
	t_map_pos3: { label: "mapping(address => struct BoxV2.Pos)", numberOfBytes: "32", encoding: "mapping", key: "t_address", value: "t_pos3" },
	t_map_uint_key: { label: "mapping(uint256 => struct Box.Pos)", numberOfBytes: "32", encoding: "mapping", key: "t_uint256", value: "t_pos" },
	t_dyn_pos: { label: "struct Box.Pos[]", numberOfBytes: "32", encoding: "dynamic_array", base: "t_pos" },
	t_dyn_pos3: { label: "struct BoxV2.Pos[]", numberOfBytes: "32", encoding: "dynamic_array", base: "t_pos3" },
};

function v(label: string, slot: number, type: string, offset = 0): SolcVariable {
	return { label, slot: String(slot), offset, type };
}
const layout = (...storage: SolcVariable[]): SolcLayout => ({ storage, types: T });

const base = layout(v("owner", 0, "t_address"), v("paused", 0, "t_bool", 20), v("value", 1, "t_uint256"), v("__gap", 2, "t_gap50"));

test("the same layout, or one with variables added after, in a gap or in a slot's free bytes", () => {
	expect(compareLayouts(base, base)).toEqual({ errors: [], warnings: [] });
	// appended after the gap; into the gap (which shrinks by as much); packed after `paused`
	const grown = layout(v("owner", 0, "t_address"), v("paused", 0, "t_bool", 20), v("flag", 0, "t_bool", 21), v("value", 1, "t_uint256"), v("step", 2, "t_uint256"), v("__gap", 3, "t_gap49"), v("extra", 52, "t_uint256"));
	expect(compareLayouts(base, grown)).toEqual({ errors: [], warnings: [] });
	// the gap can go entirely
	expect(compareLayouts(base, layout(v("owner", 0, "t_address"), v("paused", 0, "t_bool", 20), v("value", 1, "t_uint256"))).errors).toEqual([]);
});

test("a variable inserted before others moves them; removed and retyped variables", () => {
	const inserted = layout(v("owner", 0, "t_address"), v("paused", 0, "t_bool", 20), v("step", 1, "t_uint256"), v("value", 2, "t_uint256"));
	expect(compareLayouts(base, inserted).errors).toEqual(["value moved from slot 1 to slot 2"]);
	expect(compareLayouts(base, layout(v("owner", 0, "t_address"), v("paused", 0, "t_bool", 20))).errors).toEqual(["value (uint256, slot 1) was removed"]);
	expect(compareLayouts(base, layout(v("owner", 0, "t_address"), v("paused", 0, "t_bool", 20), v("value", 1, "t_int256"))).errors).toEqual(["value (slot 1) changed from uint256 to int256"]);
	// a gap where a variable was isn't the variable
	expect(compareLayouts(base, layout(v("owner", 0, "t_address"), v("paused", 0, "t_bool", 20), v("__gap", 1, "t_gap50"))).errors).toEqual(["value (uint256, slot 1) was removed"]);
});

test("renamed variables only warn", () => {
	const renamed = layout(v("admin", 0, "t_address"), v("paused", 0, "t_bool", 20), v("value", 1, "t_uint256"));
	expect(compareLayouts(base, renamed)).toEqual({ errors: [], warnings: ["owner (slot 0) is called admin now"] });
});

test("types stored alike: address and contract types, string and bytes, enums", () => {
	const old = layout(v("token", 0, "t_address"), v("name", 1, "t_string"), v("kind", 2, "t_enum_A"));
	const next = layout(v("token", 0, "t_contract_IERC20"), v("name", 1, "t_bytes"), v("kind", 2, "t_enum_B"));
	expect(compareLayouts(old, next)).toEqual({ errors: [], warnings: [] });
	expect(compareLayouts(layout(v("x", 0, "t_uint256")), layout(v("x", 0, "t_uint128"))).errors).toEqual(["x (slot 0) changed from uint256 to uint128"]);
	expect(compareLayouts(layout(v("x", 0, "t_uint256")), layout(v("x", 0, "t_string"))).errors).toEqual(["x (slot 0) changed from uint256 to string: it's stored differently"]);
	expect(compareLayouts(layout(v("x", 0, "t_arr3")), layout(v("x", 0, "t_arr4"))).errors).toEqual(["x (slot 0) changed from uint256[3] to uint256[4]: the array's length changed"]);
});

test("structs: fields can be added at the end in a mapping or dynamic array, not in place", () => {
	expect(compareLayouts(layout(v("m", 0, "t_map_pos")), layout(v("m", 0, "t_map_pos3"))).errors).toEqual([]);
	expect(compareLayouts(layout(v("d", 0, "t_dyn_pos")), layout(v("d", 0, "t_dyn_pos3"))).errors).toEqual([]);
	expect(compareLayouts(layout(v("p", 0, "t_pos")), layout(v("p", 0, "t_pos3"))).errors).toEqual(["p (slot 0) changed from struct Box.Pos to struct BoxV2.Pos: the struct's size changed"]);
	// removing a field, even at the end of a mapping's struct, loses data
	expect(compareLayouts(layout(v("m", 0, "t_map_pos3")), layout(v("m", 0, "t_map_pos"))).errors).toEqual([
		"m (slot 0) changed from mapping(address => struct BoxV2.Pos) to mapping(address => struct Box.Pos): the struct lost its field c",
	]);
	expect(compareLayouts(layout(v("m", 0, "t_map_pos")), layout(v("m", 0, "t_map_uint_key"))).errors).toEqual([
		"m (slot 0) changed from mapping(address => struct Box.Pos) to mapping(uint256 => struct Box.Pos): its key changed from address to uint256",
	]);
});
