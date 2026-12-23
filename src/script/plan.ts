// The plan as a terminal table (`--dry`) or JSON (`--json`).

import { fmtNative } from "../../ui/lib/format.ts";
import { c } from "../color.ts";
import { memberOf } from "../values.ts";
import type { Plan, Step, UnitPlan } from "./engine.ts";

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

function fmtGas(g: string | undefined) {
	if (!g || g === "0") return "";
	const n = Number(g);
	return n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n);
}

function fmtValue(v: unknown, max = 42) {
	const s = typeof v === "string" ? (v.startsWith("0x") ? v : JSON.stringify(v)) : v === undefined ? "" : JSON.stringify(v);
	return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** Events shown per step; the rest are counted. */
const EVENTS_SHOWN = 10;

/** The sender and the plan's deployments by address (lowercase), to name them in events. */
function planNames(plan: Plan) {
	const names = new Map<string, string>([[plan.sender.toLowerCase(), "sender"]]);
	for (const u of plan.units) {
		if (u.implementation) names.set(u.implementation.address.toLowerCase(), `${u.implementation.label} v${u.implementation.version}`);
		if (!u.address) continue;
		names.set(u.address.toLowerCase(), (u.kind === "deploy" || u.kind === "use" || u.kind === "upgrade") && u.label ? `${u.label} v${u.version}` : u.key);
	}
	return names;
}

/** "⚡ Token.Transfer(from=0x0000…0000, to=Vault v1, value=100)", one line per event. */
function eventLines(s: Step, names: Map<string, string>): string[] {
	const events = s.events ?? [];
	const value = (v: unknown, type = "", members?: readonly string[]) =>
		memberOf(v, members) ??
		(typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v) ? (names.get(v.toLowerCase()) ?? short(v)) : /^u?int\d*$/.test(type) ? String(v) : fmtValue(v, 34));
	const lines = events.slice(0, EVENTS_SHOWN).map((e) => {
		const who = e.contract ?? short(e.address);
		if (!e.name) return c.gray(`⚡ ${who}: ${e.topic ? `event ${e.topic.slice(0, 10)}… (no ABI for it)` : "anonymous event"}`);
		const args = (e.args ?? []).map((a, i) => `${e.params?.[i]?.name || i}=${value(a, e.params?.[i]?.type, e.params?.[i]?.members)}`).join(", ");
		return `${c.cyan("⚡")} ${who}.${e.name}${c.gray(`(${args})`)}`;
	});
	const more = events.length - Math.min(events.length, EVENTS_SHOWN) + (s.moreEvents ?? 0);
	if (more > 0) lines.push(c.gray(`… ${more} more event${more === 1 ? "" : "s"}`));
	return lines;
}

/** What the unit is: "Token v1", "prompt uint256", "call", … */
function what(u: UnitPlan) {
	switch (u.kind) {
		case "deploy":
		case "use": {
			if (!u.label) return u.kind;
			const v = `${u.label} v${u.version}`;
			return u.contract && u.contract !== u.label ? `${v} (${u.contract})` : v;
		}
		case "upgrade":
			return u.label ? `${u.label} v${u.version} → ${u.contract}` : "upgrade";
		case "at":
			return u.contract ?? "at";
		default:
			return u.kind;
	}
}

/** What happened: "deploy (create2)", "reuse", a value, … */
function result(u: UnitPlan, plan: Plan) {
	if (u.status === "not run") return c.gray("not run");
	if (u.status === "failed") return c.red("failed");
	if (u.status === "skipped") return c.gray("skipped");
	switch (u.kind) {
		case "deploy":
			return u.status === "reused" ? c.cyan("reuse") : u.status === "adopted" ? c.cyan("adopt (already on chain)") : c.green(`deploy (${u.method})`);
		case "use":
			return c.cyan("use");
		case "upgrade":
			return u.status === "reused" ? c.cyan("already upgraded") : c.green("upgrade");
		case "at":
			return c.gray("at");
		case "prompt": {
			const p = plan.prompts.find((x) => x.key === u.key);
			return `${fmtValue(u.value)} ${c.gray(`(${u.source === "set" ? "--set" : "default"}, ${p?.type})`)}`;
		}
		case "call":
			return c.yellow(`${u.steps.length} transaction${u.steps.length === 1 ? "" : "s"}`) + (u.value !== undefined && typeof u.value !== "object" ? c.gray(` → ${fmtValue(u.value)}`) : "");
		case "compute":
			return fmtValue(u.value);
	}
}

// visible width, ignoring ANSI colors
const width = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "").length;
const pad = (s: string, n: number) => s + " ".repeat(Math.max(0, n - width(s)));
const padStart = (s: string, n: number) => " ".repeat(Math.max(0, n - width(s))) + s;

export function formatPlan(plan: Plan, symbol = "ETH"): string {
	const out: string[] = [];
	const who = {
		flag: "--from",
		env: `QUENCH_FROM_${plan.chain.id}`,
		records: "last deployer on record",
		placeholder: `placeholder account; pass --from, or set QUENCH_FROM_${plan.chain.id}, to simulate as yours`,
	}[plan.senderSource];
	out.push(`  ${c.bold("plan")}    ${plan.script} on ${plan.chain.name} (${plan.chain.id})`);
	out.push(`  ${c.gray("sender")}  ${plan.sender} ${c.gray(`(${plan.senderName ? `${plan.senderName}, ` : ""}${who})`)}`);
	const safe = plan.safe;
	if (safe) {
		out.push(`  ${c.gray("safe")}    ${safe.threshold} of ${safe.owners.length} owners, nonce ${safe.nonce} ${c.gray("· export the plan for it in the browser (Transaction Builder)")}`);
		const p = safe.proposed;
		if (p?.executed) out.push(`  ${c.gray("")}        ${c.green(`executed the batch exported ${p.at.slice(0, 16).replace("T", " ")} in ${p.executed}`)}${c.gray(" · record it in the browser")}`);
		else if (p) out.push(`  ${c.gray("")}        ${c.yellow(`batch exported ${p.at.slice(0, 16).replace("T", " ")} (${p.transactions} transactions), not executed yet`)}`);
	}
	out.push("");

	const price = plan.gasPrice ? BigInt(plan.gasPrice) : undefined;
	const cost = (gas?: string) => (gas && gas !== "0" && price ? fmtNative(BigInt(gas) * price, symbol) : "");
	const keyW = Math.max(4, ...plan.units.map((u) => u.key.length));
	const whatW = Math.max(4, ...plan.units.map((u) => width(what(u))));
	const resW = Math.max(6, ...plan.units.map((u) => Math.min(48, width(result(u, plan)))));
	out.push(c.gray(`  ${padStart("#", 3)}  ${pad("unit", keyW)}  ${pad("what", whatW)}  ${pad("result", resW)}  ${pad("address", 13)}  ${padStart("gas", 7)}  cost`));

	const names = planNames(plan);
	for (const u of plan.units) {
		const single = u.kind === "deploy" && u.steps.length === 1;
		out.push(
			`  ${padStart(String(u.n), 3)}  ${pad(u.status === "not run" ? c.gray(u.key) : c.bold(u.key), keyW)}  ${pad(what(u), whatW)}  ${pad(result(u, plan), resW)}  ` +
				`${pad(u.address ? short(u.address) : "", 13)}  ${padStart(single ? fmtGas(u.gas) : "", 7)}  ${single ? cost(u.gas) : ""}`,
		);
		if (u.deps.length) out.push(c.gray(`       depends on ${u.deps.join(", ")}`));
		if (u.libraries) out.push(c.gray(`       links ${Object.entries(u.libraries).map(([n, a]) => `${n} ${short(a)}`).join(", ")}`));
		if (u.implementation && u.kind === "deploy") {
			const i = u.implementation;
			out.push(c.gray(`       behind ${u.proxy?.kind === "ownable" ? `an ownable proxy (owner ${names.get(u.proxy.owner!.toLowerCase()) ?? short(u.proxy.owner!)})` : "an ERC-1967 proxy"}${u.proxy?.initializer ? `, calling ${u.proxy.initializer.split("(")[0]}` : ""}; implementation ${i.label} v${i.version} ${short(i.address)} (${i.status === "reused" ? "reused" : i.status === "adopted" ? "adopted" : "deployed"})`));
		}
		if (u.kind === "upgrade" && u.implementation) {
			const i = u.implementation;
			const call = u.upgrade?.call ? `, then calls ${u.upgrade.call.split("(")[0]}` : "";
			out.push(c.gray(`       implementation ${i.label} v${i.version} ${short(i.address)} (${i.status === "reused" ? "reused" : i.status === "adopted" ? "adopted" : "deployed"})${u.upgrade ? `; was ${names.get(u.upgrade.from.toLowerCase()) ?? short(u.upgrade.from)}` : ""}${call}`));
			for (const s of u.steps) {
				out.push(`       ${pad(c.gray(`↳ ${s.kind === "deploy" ? `${s.label} (implementation)` : `${s.label}.${s.fn?.split("(")[0]}`}`), keyW + whatW + resW + 4)}  ${pad(short(s.address), 13)}  ${padStart(fmtGas(s.gas), 7)}  ${cost(s.gas)}`);
				for (const l of eventLines(s, names)) out.push(`         ${l}`);
			}
		}
		// behind a proxy: the implementation's and the proxy's transactions
		if (u.kind === "deploy" && u.steps.length > 1) {
			for (const s of u.steps) {
				out.push(`       ${pad(c.gray(`↳ ${s.label}${s === u.steps.at(-1) ? " (proxy)" : " (implementation)"}`), keyW + whatW + resW + 4)}  ${pad(short(s.address), 13)}  ${padStart(fmtGas(s.gas), 7)}  ${cost(s.gas)}`);
				for (const l of eventLines(s, names)) out.push(`         ${l}`);
			}
		}
		if (single) for (const l of eventLines(u.steps[0]!, names)) out.push(`       ${l}`);
		if (u.kind === "call") {
			for (const s of u.steps) {
				out.push(
					`       ${pad(c.gray(`↳ ${s.label ?? s.contract}.${s.fn?.split("(")[0]}`), keyW + whatW + resW + 4)}  ${pad(short(s.address), 13)}  ${padStart(fmtGas(s.gas), 7)}  ${cost(s.gas)}` +
						(s.value && s.value !== "0" ? c.gray(`  value ${fmtNative(BigInt(s.value), symbol)}`) : ""),
				);
				for (const l of eventLines(s, names)) out.push(`         ${l}`);
			}
		}
		for (const l of u.logs) out.push(`       ${c.magenta("›")} ${l}`);
		for (const w of u.warnings ?? []) out.push(`       ${c.yellow(`⚠ ${w}`)}`);
	}

	if (plan.error) {
		out.push("");
		out.push(`  ${c.red(`✗ ${plan.error.unit} (#${plan.error.n}):`)} ${plan.error.message.replace(/\n/g, "\n    ")}`);
		if (plan.error.at) out.push(c.gray(`    at ${plan.error.at}`));
	} else {
		const txs = plan.units.reduce((n, u) => n + u.steps.length, 0);
		out.push("");
		out.push(
			`  ${c.bold(`${txs} transaction${txs === 1 ? "" : "s"}`)}` +
				(txs ? `  ·  gas ${fmtGas(plan.gas)}${plan.cost ? `  ·  ${c.green(fmtNative(BigInt(plan.cost), symbol))}` : ""}` : ""),
		);
		if (plan.funds) out.push(`  ${c.yellow(`⚠ the sender has ${fmtNative(BigInt(plan.funds.balance), symbol)}; this plan needs about ${fmtNative(BigInt(plan.funds.needed), symbol)}`)}`);
	}
	return out.join("\n");
}

export function planJSON(plan: Plan): string {
	return JSON.stringify(plan, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2);
}
