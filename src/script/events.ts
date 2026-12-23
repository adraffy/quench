// What a plan's transaction changed, as the events it emitted: each log decoded with the ABI of the
// contract that emitted it when quench knows that contract (deployed or named in the plan, or on
// record), else with any of the project's events that matches its signature.

import type { Abi, AbiEvent, AbiParameter, Address, Hex } from "viem";
import { decodeEventLog, getAddress, toEventSelector, toEventSignature } from "viem";
import type { Contract } from "../artifacts.ts";
import type { EnumParam, Enums } from "../values.ts";
import { withEnums } from "../values.ts";

/** an ABI parameter's name and type; a tuple's fields and an enum's member names too */
export type EventParam = { name: string; type: string; components?: EventParam[]; members?: readonly string[] };

/** An event a step's transaction emitted. */
export type StepEvent = {
	address: Address;
	/** the emitting contract's label (or name), when quench knows it */
	contract?: string;
	/** decoded: the event's name, signature ("Transfer(address,address,uint256)"), arguments, and their names and types */
	name?: string;
	signature?: string;
	args?: unknown[];
	params?: EventParam[];
	/** not decoded: the log's first topic (none for an anonymous event) */
	topic?: Hex;
};

/** A log as a receipt has it. */
export type RawLog = { address: Address; data: Hex; topics: readonly Hex[] };

/** Events kept per step; a loop that emits thousands only says how many more there were. */
export const EVENTS_KEPT = 50;

export const paramsOf = (inputs: readonly AbiParameter[], enums?: Enums): EventParam[] =>
	withEnums(inputs, enums).map((p: EnumParam) => {
		const components = (p as { components?: readonly AbiParameter[] }).components;
		return { name: p.name ?? "", type: p.type, ...(components ? { components: paramsOf(components) } : {}), ...(p.members ? { members: p.members } : {}) };
	});

const eventsOf = (abi: Abi) => abi.filter((x): x is AbiEvent => x.type === "event" && !x.anonymous);

/** bigints as decimal strings, deeply: events are sent to the page as JSON */
const plain = (v: unknown): unknown =>
	typeof v === "bigint" ? v.toString() : Array.isArray(v) ? v.map(plain) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)])) : v;

function decodeWith(event: AbiEvent, log: RawLog, enums?: Enums): Omit<StepEvent, "address" | "contract"> | undefined {
	try {
		const d = decodeEventLog({ abi: [event], data: log.data, topics: log.topics as [Hex, ...Hex[]], strict: true });
		const named = event.inputs.every((p) => p.name);
		const args = named ? event.inputs.map((p) => (d.args as Record<string, unknown>)[p.name!]) : (d.args as unknown as unknown[]);
		return { name: event.name, signature: toEventSignature(event), args: plain(args) as unknown[], params: paramsOf(event.inputs, enums) };
	} catch {
		return undefined;
	}
}

export class EventDecoder {
	private known = new Map<string, { abi: Abi; name: string; enums?: Enums }>();
	private bySelector?: Map<Hex, AbiEvent[]>;

	constructor(private readonly contracts: readonly Contract[]) {}

	/** The contract at `address` (later calls win: a plan's own handle over a record). */
	know(address: Address, abi: Abi, name: string, enums?: Enums) {
		this.known.set(address.toLowerCase(), { abi, name, enums });
	}

	/** Each log, decoded where an ABI fits; at most EVENTS_KEPT, and how many more there were. */
	decode(logs: readonly RawLog[]): { events: StepEvent[]; more: number } {
		const events = logs.slice(0, EVENTS_KEPT).map((log) => this.decodeOne(log));
		return { events, more: Math.max(0, logs.length - EVENTS_KEPT) };
	}

	private decodeOne(log: RawLog): StepEvent {
		const address = getAddress(log.address);
		const known = this.known.get(address.toLowerCase());
		const base = { address, ...(known ? { contract: known.name } : {}) };
		const topic = log.topics[0];
		if (!topic) return base;
		const own = known ? eventsOf(known.abi).filter((e) => toEventSelector(e) === topic) : [];
		for (const e of [...own, ...(this.index().get(topic) ?? [])]) {
			// another contract's event with this signature may have another enum there
			const d = decodeWith(e, log, own.includes(e) ? known?.enums : undefined);
			if (d) return { ...base, ...d };
		}
		return { ...base, topic };
	}

	/** every event in the project's build, by selector (one per distinct signature and indexing) */
	private index() {
		if (this.bySelector) return this.bySelector;
		const map = new Map<Hex, AbiEvent[]>();
		const seen = new Set<string>();
		for (const c of this.contracts) {
			for (const e of eventsOf(c.abi)) {
				const key = `${toEventSignature(e)}|${e.inputs.map((p) => (p.indexed ? 1 : 0)).join("")}`;
				if (seen.has(key)) continue;
				seen.add(key);
				const sel = toEventSelector(e);
				map.set(sel, [...(map.get(sel) ?? []), e]);
			}
		}
		this.bySelector = map;
		return map;
	}
}
