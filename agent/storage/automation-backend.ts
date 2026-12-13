import { AsyncLocalStorage } from 'node:async_hooks';
import withWorkflowLock from './workflow-lock.ts';

import nodeErrorCode from '../../utils/node-error-code.ts';
import { AutomationError, CodexAutomationError } from '../automations/automation-errors.ts';
import type { Ledger as CodexAutomationLedger } from '../automations/codex-automation-snapshot.ts';
import type { AutomationLedger } from '../automations/automation-store.ts';
import type { BoundStorage } from './storage-lifecycle.ts';

export type RegistrationLedger = CodexAutomationLedger | AutomationLedger;
export const maximumLedgerBytes = 1024 * 1024;

export default function automationLedgerStorage(
  runtime: 'codex' | 'openclaw',
  scope: string,
  agent: Pick<BoundStorage['agent'], 'readAutomationLedger' | 'saveAutomationLedger'>,
) {
  return {
    async read(selector?: string | { id: string }): Promise<unknown> {
      return agent.readAutomationLedger(scope, selector).catch((error: unknown) => {
        if (nodeErrorCode(error) !== 'ENOENT') throw error;
        return undefined;
      });
    },
    async write(ledger: RegistrationLedger, expected: RegistrationLedger) {
      try {
        await agent.saveAutomationLedger(runtime, ledger, expected);
      } catch (error) {
        // The lazy storage module can have its own copy of the workflow error classes.
        if (!(error instanceof Error)) throw error;
        const code = nodeErrorCode(error);
        if (code !== 'automation-journal-busy' && code !== 'automation-ownership-invalid')
          throw error;
        const ErrorType = runtime === 'codex' ? CodexAutomationError : AutomationError;
        if (error instanceof ErrorType) throw error;
        throw new ErrorType(code);
      }
    },
  };
}

const registrationThread = new AsyncLocalStorage<ReadonlySet<string>>();

function lockThreads<T>(path: string, run: () => Promise<T>) {
  return withWorkflowLock(path, 'Automation conversations', run, {
    retries: { factor: 1, minTimeout: 25, maxTimeout: 25, retries: 40 },
  });
}

// Acquire only selected binding keys in a common order. A nested native
// resolution may reuse its registration's bindings, never an unrelated key.
export function withRegistrationThread<T>(
  agent: BoundStorage['agent'],
  scope: string,
  run: () => Promise<T>,
  keys: string[] = [],
) {
  const paths = [
    ...new Set(
      keys.map((key) => agent.workflowLockPath('automation-threads', JSON.stringify([scope, key]))),
    ),
  ].sort();
  const acquire = (index: number): Promise<T> => {
    const path = paths[index];
    return path
      ? lockThreads(path, () => acquire(index + 1))
      : registrationThread.run(new Set(paths), run);
  };
  return acquire(0);
}
export function withAutomationThreadLock<T>(
  agent: BoundStorage['agent'],
  scope: string,
  keys: string[],
  run: () => Promise<T>,
) {
  const held = registrationThread.getStore();
  if (
    held &&
    keys.every((key) =>
      held.has(agent.workflowLockPath('automation-threads', JSON.stringify([scope, key]))),
    )
  )
    return registrationThread.exit(run);
  return withRegistrationThread(agent, scope, run, keys);
}
