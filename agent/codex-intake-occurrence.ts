import type { codexDispatchNative } from './tasks/dispatch/codex-dispatch-native.ts';
import type CodexDispatchStore from './tasks/dispatch/codex-dispatch-state.ts';

type State = Pick<Awaited<ReturnType<CodexDispatchStore['read']>>, 'run' | 'checked'>;
type Occurrence = Awaited<ReturnType<ReturnType<typeof codexDispatchNative>['occurrence']>>;

async function recordOccurrence(state: State, occurrence: Occurrence, save: () => Promise<void>) {
  if (state.run?.id === occurrence.id) {
    if (state.run.automationId !== occurrence.automationId)
      throw new Error('dispatch-occurrence-mismatch');
    return;
  }
  state.run = { ...occurrence, actions: 0 };
  delete state.checked;
  await save();
}

/** check scheduling once per native occurrence; pause never revokes an accepted run. */
export default async function acceptCodexIntakeOccurrence(
  state: State,
  occurrence: Occurrence,
  assertActive: () => Promise<unknown>,
  save: () => Promise<void>,
) {
  if (state.run?.id !== occurrence.id) await assertActive();
  return recordOccurrence(state, occurrence, save);
}

/** Commit native scan evidence only if its reset and accepted occurrence are still current. */
export function registerVerifiedScan(
  journal: CodexDispatchStore,
  before: Pick<Awaited<ReturnType<CodexDispatchStore['readEnvelope']>>, 'run' | 'resetGeneration'>,
  occurrence: Occurrence,
) {
  return journal.observeIntake(async (state, save) => {
    if (state.resetGeneration !== before.resetGeneration)
      throw new Error('notification-reset-stale-operation');
    if (state.run?.id !== occurrence.id && state.run?.id !== before.run?.id) {
      // A fresh active scan can follow the other coordinator. Retained authority
      // cannot restore a displaced turn, and a stale lookup cannot replace a sibling turn.
      if (before.run?.id === occurrence.id || state.run?.automationId === occurrence.automationId)
        throw new Error('dispatch-occurrence-mismatch');
    }
    await recordOccurrence(state, occurrence, save);
  });
}
