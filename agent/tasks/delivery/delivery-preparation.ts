import { deliveryHasEffects, selectDeliveryBase } from './delivery-base.ts';
import type IssueDeliveryProvider from '../../../channels/github/publication/issue-delivery.ts';
import type { SharedDispatchRecord } from '../dispatch/dispatch-state.ts';
import type { IssueDeliveryState } from './issue-delivery-state.ts';

/** only creation owns draft state; uncertain retries must keep original intent. */
export function selectCreationDraft(previous: IssueDeliveryState | undefined, requested?: boolean) {
  if (previous?.pullRequest) return;
  const retained = previous?.creationDraft;
  if (previous?.creationAttempted && requested !== undefined && requested !== (retained ?? false))
    throw new Error('delivery-content-changed');
  return requested ?? retained;
}

/** preserve non-closing intent across lost creation responses. */
export function selectIssueClosure(
  previous: IssueDeliveryState | undefined,
  requested: boolean | undefined,
  adopted: boolean,
  { title, body }: Pick<IssueDeliveryState, 'title' | 'body'>,
) {
  if (adopted) {
    if (requested !== undefined) throw new Error('delivery-adopted-closure-unchanged');
    return;
  }
  const retained = previous?.closeIssue ?? true;
  if (previous && requested !== undefined && requested !== retained)
    throw new Error('delivery-content-changed');
  const closeIssue = requested ?? retained;
  const closingReference =
    /\b(?:close[sd]?|fix(?:es|ed)?|resolve[sd]?)\s*:?\s*(?:#\d+|[\w.-]+\/[\w.-]+#\d+|https?:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/\d+)/iu;
  if (!closeIssue && (closingReference.test(title ?? '') || closingReference.test(body ?? '')))
    throw new Error('delivery-closing-keyword-conflict');
  return closeIssue;
}

export function selectDeliveryDestination(input: {
  requestedBase?: string;
  repositoryDefault: string;
  selectedBase?: string;
  previous?: IssueDeliveryState;
}) {
  const retainedBase =
    input.selectedBase ??
    (deliveryHasEffects(input.previous) ? input.previous?.binding.base : undefined);
  return {
    base: selectDeliveryBase(input.requestedBase, input.repositoryDefault, retainedBase),
    retainedBase,
  };
}

const bindingReasons = {
  repositoryId: 'repository',
  issueId: 'issue',
  sessionId: 'session',
  threadId: 'thread',
  worktree: 'worktree',
  branch: 'branch',
  base: 'base',
  authorId: 'account',
} as const;

export function assertDeliveryBinding(
  previous: IssueDeliveryState | undefined,
  current: IssueDeliveryState['binding'],
  allowDestinationChange = false,
) {
  if (!previous) return;
  const fields: Array<keyof typeof bindingReasons> = [
    'repositoryId',
    'issueId',
    // native adapters supply an incarnation only when their host owns one.
    ...('sessionId' in current ? (['sessionId'] as const) : []),
    'threadId',
    'worktree',
    ...(!allowDestinationChange && deliveryHasEffects(previous)
      ? (['branch', 'base'] as const)
      : []),
    'authorId',
  ];
  const changed = fields.find((field) => previous.binding[field] !== current[field]);
  if (changed) throw new Error(`delivery-${bindingReasons[changed]}-changed`);
}

/** a checkpointed pr alone may still need its initial link and recipients. */
export function isCommitOnlyDelivery(
  previous: IssueDeliveryState | undefined,
  content: Pick<IssueDeliveryState, 'title' | 'body'>,
) {
  return Boolean(
    previous?.pullRequest &&
    (previous.reconciled || previous.commitOnly) &&
    !previous.contentUpdate &&
    (content.title ?? previous.title) === previous.title &&
    (content.body ?? previous.body) === previous.body,
  );
}

export function deliveryContentUpdate(
  previous: IssueDeliveryState | undefined,
  content: Pick<IssueDeliveryState, 'title' | 'body'>,
) {
  return {
    ...previous?.contentUpdate,
    ...(previous?.pullRequest && content.title !== previous.title ? { title: content.title } : {}),
    ...(previous?.pullRequest && content.body !== previous.body ? { body: content.body } : {}),
  };
}

/** Resolve a successor without changing current custody or authorizing an effect. */
export async function prepareDeliverySuccessor(input: {
  record: SharedDispatchRecord;
  branch: string;
  operation: string;
  issue: Parameters<IssueDeliveryProvider['verifySuccessor']>[0]['issue'];
  binding: Omit<IssueDeliveryState['binding'], 'branch' | 'base' | 'head'>;
  authorizeOperator(): Promise<void>;
  provider: Pick<IssueDeliveryProvider, 'verifySuccessor'>;
  signal?: AbortSignal;
}) {
  const { record, branch } = input;
  const previous = record.delivery;
  if (!branch || !['prepare', 'publish'].includes(input.operation)) return;
  if (record.deliveryHistory?.some(({ delivery }) => delivery.binding.branch === branch))
    throw new Error('delivery-branch-already-used');
  if (
    !previous ||
    branch === (previous.localBranch ?? previous.binding.branch) ||
    !deliveryHasEffects(previous) ||
    (previous.adopted &&
      !previous.reconciled &&
      !previous.pendingPush &&
      !previous.pushedHead &&
      !previous.contentUpdate)
  )
    return;
  assertDeliveryBinding(previous, { ...previous.binding, ...input.binding }, true);
  if (
    !previous.reconciled ||
    !previous.pullRequest ||
    previous.pendingPush ||
    previous.contentUpdate ||
    previous.contentUpdateAttempted
  )
    throw new Error('delivery-reconciliation-required');
  if (record.announcement?.attempted && !record.announcement.receipt)
    throw new Error('delivery-announcement-unconfirmed');
  await input.authorizeOperator();
  await input.provider.verifySuccessor({
    issue: input.issue,
    nextBranch: branch,
    binding: previous.binding,
    pullRequest: previous.pullRequest,
    signal: input.signal,
  });
  return previous;
}

/** Retain the original receipt in the same checkpoint as the fresh attempt. */
export function checkpointDeliverySuccessor(
  record: SharedDispatchRecord,
  previous: IssueDeliveryState,
) {
  record.deliveryHistory ??= [];
  record.deliveryHistory.push({
    delivery: previous,
    ...(record.announcement ? { announcement: record.announcement } : {}),
    ...(record.announcementRecovery ? { announcementRecovery: record.announcementRecovery } : {}),
  });
  delete record.announcement;
  delete record.announcementRecovery;
  delete record.pullRequestLink;
}
