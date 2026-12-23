// "Use these arguments": what to fill the Deploy form with to deploy a recorded contract again.

import type { AbiParameter } from "viem";
import type { ContractInfo, Deployment, DeploymentDetails } from "../api.ts";

/** The parts of the form (DeployView's draft) a deployment fills; what isn't here stays as it was. */
export type Refill = {
	args: unknown[];
	label: string;
	version: string;
	value: string;
	/** behind a new proxy, calling the initializer with the recorded values */
	proxy?: { on: true; mode: "new"; kind: "erc1967" | "ownable"; owner?: string; initializer: string; args: unknown[] };
};

/** The contract to open and what to fill in, or why the build can't take these arguments; undefined when there are none. */
export function refill(d: Deployment, details: DeploymentDetails, contracts: readonly ContractInfo[], deployments: readonly Deployment[]): { contract: ContractInfo; fill: Refill } | { why: string } | undefined {
	const { ctor, initializer, value = "" } = details;
	if (!ctor) return undefined;
	const byArtifact = (artifact: string) => contracts.find((c) => c.fqn === artifact && c.deployable);
	const labelFor = (c: ContractInfo) => (d.label === c.name ? "" : d.label);
	if (!d.proxy) {
		if (!ctor.args.length && !value) return undefined;
		const contract = byArtifact(d.artifact);
		if (!contract) return { why: `${nameOf(d.artifact)} isn't in the build anymore` };
		const args = ctor.params && formValues(contract.ctor?.inputs ?? [], ctor.params, ctor.args);
		if (!args) return { why: `${contract.name}'s constructor takes other arguments in this build` };
		return { contract, fill: { args, label: labelFor(contract), version: "", value } };
	}
	if (!initializer?.signature || !initializer.params) return undefined;
	// the implementation it was deployed with; the record's may be a later one
	const first = String(ctor.args[0]).toLowerCase();
	const impl = deployments.find((x) => x.address.toLowerCase() === first);
	const contract = impl && byArtifact(impl.artifact);
	if (!contract) return { why: impl ? `${nameOf(impl.artifact)} isn't in the build anymore` : "its first implementation isn't on record" };
	const args = formValues(initializer.params, initializer.params, initializer.args)!;
	const own = contract.ctor?.inputs ?? [];
	return {
		contract,
		fill: {
			// the implementation's own constructor, for when the build's code needs deploying first
			args: (impl.argsUnknown ? undefined : formValues(own, own, impl.args)) ?? [],
			label: labelFor(contract),
			version: "",
			value,
			proxy: { on: true, mode: "new", kind: d.proxy.kind, ...(d.proxy.owner ? { owner: d.proxy.owner } : {}), initializer: initializer.signature, args },
		},
	};
}

const nameOf = (artifact: string) => artifact.split(":").at(-1)!;

type P = { name?: string; type: string; components?: readonly P[] };
const typesOf = (ps: readonly P[]): string => ps.map((p) => (p.components ? `(${typesOf(p.components)})${p.type.slice(5)}` : p.type)).join();

/** Recorded values as the form holds them (text, lists, structs by field name); undefined if `inputs` aren't what they were recorded for. */
export function formValues(inputs: readonly AbiParameter[], recorded: readonly P[], args: readonly unknown[]): unknown[] | undefined {
	if (args.length !== inputs.length || typesOf(inputs) !== typesOf(recorded)) return undefined;
	return inputs.map((p, i) => formValue(p, recorded[i]!, args[i]));
}

function formValue(p: P, was: P, v: unknown): unknown {
	if (/\[\d*\]$/.test(p.type)) {
		const item = (x: P) => ({ ...x, type: x.type.replace(/\[\d*\]$/, "") });
		return (Array.isArray(v) ? v : []).map((x) => formValue(item(p), item(was), x));
	}
	if (p.components) {
		// recorded by position or by name; fields may have been renamed since
		const at = (i: number) => (Array.isArray(v) ? v[i] : (v as Record<string, unknown> | undefined)?.[was.components![i]!.name || String(i)]);
		return Object.fromEntries(p.components.map((c, i) => [c.name || String(i), formValue(c, was.components![i]!, at(i))]));
	}
	return typeof v === "boolean" ? v : String(v ?? "");
}
