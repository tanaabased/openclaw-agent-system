import { Type, type Static } from 'typebox';
import { Value } from 'typebox/value';
import { automationHash } from '../automation-hash.ts';
import { automationRecordSchema, codexAutomationMarker } from './codex-automation-plan.ts';
import { nativeAutomationSchema } from './codex-automation-state.ts';
import { CodexAutomationError } from './automation-errors.ts';

const hash = Type.String({ pattern: '^[a-f0-9]{64}$' });
const actionSchema = Type.Object(
  {
    manifestId: Type.String(),
    mode: Type.Union([Type.Literal('create'), Type.Literal('update'), Type.Literal('delete')]),
    review: Type.Optional(Type.Boolean()),
    id: Type.Optional(Type.String()),
    expected: nativeAutomationSchema,
    removed: Type.Boolean(),
    retire: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);
export const ledgerSchema = Type.Object(
  {
    version: Type.Literal(1),
    scope: hash,
    records: Type.Array(automationRecordSchema),
    binding: Type.Optional(
      Type.Object(
        { workspace: Type.String(), codexHome: Type.String(), agentId: Type.String() },
        { additionalProperties: false },
      ),
    ),
    retired: Type.Optional(Type.Array(automationRecordSchema)),
    pending: Type.Optional(
      Type.Object(
        {
          digest: hash,
          manifestDigest: Type.String(),
          action: actionSchema,
          beforeHash: Type.Optional(hash),
          othersHash: Type.Optional(hash),
          targetBefore: Type.Optional(
            Type.Object(
              { hash, nativeIds: Type.Array(Type.String()) },
              { additionalProperties: false },
            ),
          ),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);
// discover ownership before validating payloads that another installation alone consumes.
const ownershipSchema = Type.Object(
  {
    version: ledgerSchema.properties.version,
    scope: hash,
    binding: ledgerSchema.properties.binding,
  },
  { additionalProperties: true },
);

export type Ledger = Static<typeof ledgerSchema>;
export function validCodexScheduleOwner(
  value: unknown,
  scope: string,
  agentId?: string,
): value is Static<typeof ownershipSchema> {
  if (!Value.Check(ownershipSchema, value) || value.scope !== scope) return false;
  const binding = value.binding;
  return (
    !binding ||
    ((agentId === undefined || binding.agentId === agentId) &&
      scope ===
        automationHash({
          runtime: 'codex',
          profile: binding.codexHome,
          workspaceDir: binding.workspace,
          agentId: binding.agentId,
        }))
  );
}

export function validateCodexLedger(ledger: unknown, scope: string, agentId: string): Ledger {
  if (!Value.Check(ledgerSchema, ledger) || !validCodexScheduleOwner(ledger, scope, agentId))
    throw new CodexAutomationError('automation-ownership-invalid');
  if (ledger.pending && !ledger.pending.targetBefore && !ledger.pending.beforeHash)
    throw new CodexAutomationError('automation-ownership-invalid');
  for (const record of ledger.records) {
    if (
      !record.definition.prompt.endsWith(codexAutomationMarker(scope, record.id)) ||
      (record.retired && (!record.removed || ledger.pending?.action.manifestId === record.id))
    )
      throw new CodexAutomationError('automation-ownership-invalid');
  }
  return ledger;
}
