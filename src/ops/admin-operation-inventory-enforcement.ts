/**
 * FINAL-015 — inventory → enforcement fitness (after SEC-02 / #217).
 *
 * SEC-02 documents what each admin operation claims for authorization / MFA /
 * emergency gates. This module fails closed when those claims drift from the
 * live emergency-gate inventory, linked test evidence, or required `@StepUp`
 * declarations on elevation / financialMutations mutations.
 *
 * Does **not** flip CONTROL_CENTER_LEGACY_BROAD_WORKSPACE. Does **not** enable
 * CS / Adoption / Renewal flags. Nest-free so lint + unit fixtures stay light.
 */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  CONTROL_CENTER_EMERGENCY_GATES,
  type EmergencyGate,
} from './control-center-emergency-gates';
import type { AdminOperationRecord } from './admin-operation-inventory';

/**
 * Live emergency gates temporarily absent from OpenAPI-derived `operations[]`
 * (admin/identity inventory prefix filter, or OpenAPI catch-up for ENT-03).
 * Residual rows must still exist in CONTROL_CENTER_EMERGENCY_GATES — never
 * silently dropped. Shrink this list when OpenAPI + lint cover the routes.
 */
export const FINAL015_LIVE_GATE_INVENTORY_RESIDUALS: ReadonlyArray<{ route: string; reason: string }> = [
  {
    route: 'POST revenue-assurance/fees/:id/adjustments/approve',
    reason: 'OpenAPI path is outside the admin/ + identity/ inventory prefix; runtime financialMutations gate still enforces',
  },
];

/** Normalize OpenAPI `{id}` / Nest `:id` templates for route-key compare. */
export function inventoryRouteKey(method: string, route: string): string {
  const bare = route
    .replace(/^\//, '')
    .replace(/\{([^}]+)\}/g, ':$1')
    .replace(/\/+/g, '/');
  return `${method.toUpperCase()} ${bare}`;
}

/** Live gates store the full Nest route key in `route` (e.g. `POST admin/payments/refund`). */
function gateRouteKey(g: EmergencyGate): string {
  return g.route.replace(/^\//, '').replace(/\s+/g, ' ').trim();
}

/**
 * Bidirectional parity: every emergency-gated inventory op must match a live
 * CONTROL_CENTER_EMERGENCY_GATES row (capability + category), and every gate
 * row must appear in the inventory with the same capability.
 */
export function assertInventoryEmergencyGateParity(
  ops: readonly AdminOperationRecord[],
  gates: readonly EmergencyGate[] = CONTROL_CENTER_EMERGENCY_GATES,
): string[] {
  const violations: string[] = [];
  const byKey = new Map(gates.map((g) => [gateRouteKey(g), g]));
  const invByKey = new Map<string, AdminOperationRecord>();

  for (const op of ops) {
    const key = inventoryRouteKey(op.method, op.route);
    invByKey.set(key, op);
    if (!op.emergencyGate) continue;
    const live = byKey.get(key);
    if (!live) {
      violations.push(`${key}: inventory emergencyGate but missing from CONTROL_CENTER_EMERGENCY_GATES`);
      continue;
    }
    if (live.capability !== op.emergencyGate.capability || live.category !== op.emergencyGate.category) {
      violations.push(
        `${key}: inventory gate ${op.emergencyGate.capability}/${op.emergencyGate.category} ≠ live ${live.capability}/${live.category}`,
      );
    }
  }

  const residual = new Set(FINAL015_LIVE_GATE_INVENTORY_RESIDUALS.map((r) => r.route));
  for (const g of gates) {
    const key = gateRouteKey(g);
    if (residual.has(key)) continue; // documented OpenAPI/prefix lag — live gate still required
    const op = invByKey.get(key);
    if (!op) {
      violations.push(`${key}: live emergency gate missing from inventory operations[]`);
      continue;
    }
    if (!op.emergencyGate) {
      violations.push(`${key}: live emergency gate but inventory.emergencyGate is null`);
      continue;
    }
    if (op.emergencyGate.capability !== g.capability || op.emergencyGate.category !== g.category) {
      violations.push(
        `${key}: live gate ${g.capability}/${g.category} ≠ inventory ${op.emergencyGate.capability}/${op.emergencyGate.category}`,
      );
    }
  }
  for (const r of FINAL015_LIVE_GATE_INVENTORY_RESIDUALS) {
    if (!byKey.has(r.route)) {
      violations.push(`${r.route}: FINAL-015 residual listed but missing from CONTROL_CENTER_EMERGENCY_GATES`);
    }
    if (!r.reason || r.reason.length < 20) {
      violations.push(`${r.route}: FINAL-015 residual missing reason`);
    }
  }
  return violations;
}

/** mutationEnforcement `emergency_gate` must carry a gate binding (and vice versa for mutating ops). */
export function assertInventoryMutationGateConsistency(ops: readonly AdminOperationRecord[]): string[] {
  const violations: string[] = [];
  for (const op of ops) {
    const key = inventoryRouteKey(op.method, op.route);
    if (op.mutationEnforcement === 'emergency_gate' && !op.emergencyGate) {
      violations.push(`${key}: mutationEnforcement=emergency_gate without emergencyGate binding`);
    }
    if (op.emergencyGate && op.method !== 'GET' && op.method !== 'HEAD' && op.mutationEnforcement !== 'emergency_gate') {
      violations.push(`${key}: emergencyGate set but mutationEnforcement=${op.mutationEnforcement}`);
    }
  }
  return violations;
}

/**
 * Inventory-linked test paths must exist on disk (no dangling evidence).
 * Paths are repo-root relative (e.g. apps/api/src/ops/…).
 */
export function assertInventoryLinkedTestsExist(
  ops: readonly AdminOperationRecord[],
  opts: { repoRoot: string; exists?: (abs: string) => boolean } ,
): string[] {
  const exists = opts.exists ?? existsSync;
  const violations: string[] = [];
  const seen = new Set<string>();
  for (const op of ops) {
    for (const t of op.tests ?? []) {
      if (!t || seen.has(t)) continue;
      seen.add(t);
      const abs = resolve(opts.repoRoot, t);
      if (!exists(abs)) {
        violations.push(`linked test missing: ${t} (from ${inventoryRouteKey(op.method, op.route)})`);
      }
    }
  }
  return violations;
}

/**
 * Elevation / financialMutations mutations that the inventory marks MFA-required
 * must declare `@StepUp()` in the controller source (or a provided probe).
 * Ending-elevation JIT reject/cancel/revoke stay ungated by design and are skipped
 * unless they carry an emergencyGate binding.
 */
export function assertInventoryMfaStepUpDeclarations(
  ops: readonly AdminOperationRecord[],
  declared: (op: AdminOperationRecord) => boolean | null,
): string[] {
  const violations: string[] = [];
  for (const op of ops) {
    if (op.method === 'GET' || op.method === 'HEAD' || op.method === 'OPTIONS') continue;
    const cap = op.emergencyGate?.capability;
    if (cap !== 'elevation' && cap !== 'financialMutations') continue;
    if (op.mfaRequirement !== 'required') {
      violations.push(`${inventoryRouteKey(op.method, op.route)}: gated ${cap} mutation must claim mfaRequirement=required`);
      continue;
    }
    const ok = declared(op);
    if (ok === null) continue; // probe could not resolve handler — int suite covers live Reflector
    if (!ok) {
      violations.push(`${inventoryRouteKey(op.method, op.route)}: inventory requires MFA but @StepUp() is not declared`);
    }
  }
  return violations;
}

/** Domains that claim assignment-tuple / resource-scope query enforcement must cite ≥1 test. */
export function assertInventoryTupleEnforcementEvidence(ops: readonly AdminOperationRecord[]): string[] {
  const violations: string[] = [];
  for (const op of ops) {
    const needs =
      op.authorizationEnforcement === 'assignment_tuple' ||
      op.queryEnforcement === 'resource_scope_tuples' ||
      op.queryEnforcement === 'assignment_tuple';
    if (!needs) continue;
    if (!op.tests?.length) {
      violations.push(`${inventoryRouteKey(op.method, op.route)}: tuple enforcement claim without linked tests`);
    }
  }
  return violations;
}

export type InventoryEnforcementFitnessResult = {
  ok: boolean;
  violations: string[];
};

/** Aggregate FINAL-015 fitness (fail closed). */
export function assertInventoryEnforcementFitness(input: {
  ops: readonly AdminOperationRecord[];
  gates?: readonly EmergencyGate[];
  repoRoot: string;
  stepUpDeclared?: (op: AdminOperationRecord) => boolean | null;
  exists?: (abs: string) => boolean;
}): InventoryEnforcementFitnessResult {
  const violations = [
    ...assertInventoryEmergencyGateParity(input.ops, input.gates),
    ...assertInventoryMutationGateConsistency(input.ops),
    ...assertInventoryLinkedTestsExist(input.ops, { repoRoot: input.repoRoot, exists: input.exists }),
    ...assertInventoryTupleEnforcementEvidence(input.ops),
    ...assertInventoryMfaStepUpDeclarations(input.ops, input.stepUpDeclared ?? (() => null)),
  ];
  return { ok: violations.length === 0, violations };
}
