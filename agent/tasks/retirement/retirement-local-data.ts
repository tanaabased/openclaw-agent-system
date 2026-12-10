import type { SessionStorage } from '../../storage/storage-lifecycle.ts';
import { DirectEntryStore } from '../direct-entry-store.ts';
import { implementationEntriesSchema } from '../implementation/implementation-entry-state.ts';
import type { TaskAdmission } from '../task-admission.ts';
import ReplyStore, { type ReplyBinding } from '../feedback/reply-store.ts';
import {
  retirementDeliveryEffects,
  retirementReplyEffect,
  type RetirementEffect,
} from './retirement-effects.ts';

/** transfer uncertain writes before deleting the exact native task's copied local material. */
export default async function retirementLocalData(input: {
  sessionStorage: SessionStorage;
  binding: ReplyBinding;
  intake: TaskAdmission;
  retain(effects: RetirementEffect[]): Promise<void>;
}) {
  const owns = (entry: { repositoryId: string; subjectId: string }) =>
    entry.repositoryId === input.intake.repository.nodeId &&
    entry.subjectId === input.intake.issue.nodeId;
  await new ReplyStore(input.binding, input.sessionStorage).edit(async (drafts, save) => {
    await input.retain(
      drafts.flatMap((draft) => {
        const effect = retirementReplyEffect(draft);
        return effect ? [effect] : [];
      }),
    );
    drafts.splice(0);
    await save();
  });
  if ('origin' in input.intake) return;
  const store = new DirectEntryStore(
    input.binding,
    implementationEntriesSchema,
    'implementation',
    input.sessionStorage,
  );
  const entries = (await store.inspect()).filter(owns);
  const receipts = entries.flatMap((entry) =>
    retirementDeliveryEffects(entry.delivery, input.intake),
  );
  await input.retain(receipts);
  await input.sessionStorage.removeImplementationEntries(
    store.scope,
    input.intake.repository.nodeId,
    input.intake.issue.nodeId,
    entries,
    new Map(receipts.map((effect) => [effect.publicationAttempt, effect.id])),
  );
}
