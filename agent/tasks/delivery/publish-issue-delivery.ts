import type IssueDeliveryProvider from '../../../channels/github/publication/issue-delivery.ts';
import type { IssueDeliveryInput } from '../../../channels/github/publication/issue-delivery.ts';
import { gitRemoteIdentity } from '../../../tools/git/worktree-remote.ts';

interface DeliveryState {
  creationDraft?: boolean;
  creationAttempted: boolean;
  pushedHead?: string;
  pushOutcome?: 'uncertain' | 'rejected';
  pendingPush?: { previousHead: string; head: string };
  pullRequest?: IssueDeliveryInput['expectedPullRequest'];
  contentUpdate?: IssueDeliveryInput['contentUpdate'];
  contentUpdateAttempted?: boolean;
  reconciled: boolean;
  commitOnly?: true;
}

/** both native hosts resume the same publication, preserving receipts after partial failure. */
export default async function publishIssueDelivery(input: {
  delivery: DeliveryState;
  publication: IssueDeliveryInput & { headSha: string };
  provider: Pick<IssueDeliveryProvider, 'inspect' | 'publish'>;
  git(argv: string[]): Promise<string>;
  reconcileMarkedCreate?: boolean;
  retryDeniedPush?: boolean;
  authorizeRetry?(): Promise<void>;
  requirePublishedHead?: boolean;
  push?(head: string, ref: string, remotes: string[], argv: string[]): Promise<void>;
  authorize(): Promise<void>;
  beforeCreate?(): Promise<void>;
  beforeUpdate?(): void;
  beforeLink?(): Promise<void>;
  save(): Promise<void>;
}) {
  const { delivery, publication, provider, git, authorize, save } = input;
  await authorize();
  delivery.reconciled = false;
  await save();
  const ref = `refs/heads/${publication.branch}`;
  let head = publication.headSha;
  const remoteHead =
    (await git(['ls-remote', '--heads', 'origin', ref])).trim().split(/\s/u)[0] ?? '';
  // Reconciliation must never publish local commits or advance a different remote head.
  if (input.requirePublishedHead && remoteHead !== head)
    throw new Error('delivery-publication-required');
  if (publication.adoptedPullRequest && !remoteHead)
    throw new Error('delivery-source-branch-missing');
  if (remoteHead && remoteHead !== head) {
    if (
      input.reconcileMarkedCreate &&
      publication.recoverCreation &&
      publication.creationAttemptId
    ) {
      if (!/^[a-f0-9]{40,64}$/u.test(remoteHead)) throw new Error('delivery-head-invalid');
      // Recover the original create, never push the old commit over a later fast-forward.
      await git(['merge-base', '--is-ancestor', head, remoteHead]);
      head = remoteHead;
    } else {
      if (!delivery.pullRequest) throw new Error('delivery-remote-head-diverged');
      await git(['merge-base', '--is-ancestor', remoteHead, head]);
    }
  }
  const operation: IssueDeliveryInput = {
    ...publication,
    creationDraft: delivery.pullRequest ? undefined : delivery.creationDraft,
    recoverCreation: delivery.creationAttempted && !delivery.pullRequest,
    headSha: head,
    expectedPullRequest: delivery.pullRequest,
    contentUpdate: delivery.contentUpdate,
    beforeLink: async () => {
      await authorize();
      await input.beforeLink?.();
    },
    async beforeUpdate(content) {
      await authorize();
      input.beforeUpdate?.();
      delivery.contentUpdate = content;
      delivery.contentUpdateAttempted = true;
      await save();
    },
    async onUpdateRejected() {
      delivery.contentUpdateAttempted = false;
      await save();
    },
    async beforeCreate() {
      await authorize();
      await input.beforeCreate?.();
      if (delivery.creationAttempted) throw new Error('delivery-creation-uncertain');
      delivery.creationAttempted = true;
      await save();
    },
    async onCreateRejected() {
      delivery.creationAttempted = false;
      await save();
    },
    async checkpoint(receipt) {
      delivery.pullRequest = receipt;
      await save();
    },
  };
  // a prior verified push may still be absent from the provider's PR readback.
  operation.expectedPullRequest = await provider.inspect({
    ...operation,
    headSha: remoteHead,
    previousHeadSha:
      delivery.pendingPush?.head === remoteHead ? delivery.pendingPush.previousHead : undefined,
  });
  // reconcile the original attempt only after both remote and pr identity/head agree.
  // a later publication failure must not make this confirmed push block newer work.
  if (delivery.pendingPush?.head === remoteHead) {
    delete delivery.pushOutcome;
    delete delivery.pendingPush;
    await save();
  }
  const remotes = (await git(['remote', 'get-url', '--push', '--all', 'origin']))
    .trim()
    .split(/\r?\n/u);
  const repository = `${publication.item.repositoryOwner}/${publication.item.repositoryName}`;
  let destinations: string[];
  try {
    destinations = remotes.map(gitRemoteIdentity);
  } catch {
    throw new Error('delivery-push-destination-mismatch');
  }
  if (destinations.some((remote) => remote !== `github.com/${repository.toLowerCase()}`))
    throw new Error('delivery-push-destination-mismatch');
  if (remoteHead !== head) {
    await authorize();
    const createOnly = Boolean(delivery.pendingPush);
    if (delivery.pendingPush) {
      if (
        delivery.pendingPush.head !== head ||
        delivery.pendingPush.previousHead ||
        remoteHead ||
        delivery.creationAttempted ||
        delivery.pushedHead ||
        delivery.pullRequest ||
        operation.expectedPullRequest ||
        delivery.pushOutcome === 'uncertain'
      )
        throw new Error('delivery-push-uncertain');
      if (!delivery.pushOutcome) {
        if (!input.retryDeniedPush || !input.authorizeRetry)
          throw new Error('delivery-push-uncertain');
        await input.authorizeRetry();
      }
    }
    delivery.pendingPush = { previousHead: remoteHead, head };
    // Reserve before Git so overlapping or interrupted attempts never look legacy.
    delivery.pushOutcome = 'uncertain';
    await save();
    try {
      const argv = [
        'push',
        '--set-upstream',
        ...(createOnly ? [`--force-with-lease=${ref}:`] : []),
        'origin',
        `${head}:${ref}`,
      ];
      if (input.push) await input.push(head, ref, remotes, argv);
      else await git(argv);
    } catch (error) {
      const diagnostic = (
        error as { providerDiagnostic?: { provider: string; classification: string } } | null
      )?.providerDiagnostic;
      if (
        !remoteHead &&
        diagnostic?.provider === 'git' &&
        diagnostic.classification === 'permission'
      ) {
        delivery.pushOutcome = 'rejected';
        await save();
      }
      throw error;
    }
  }
  if ((await git(['ls-remote', '--heads', 'origin', ref])).trim().split(/\s/u)[0] !== head)
    throw new Error('delivery-push-unverified');
  const localBranch = (await git(['branch', '--show-current'])).trim();
  if (localBranch)
    await git(['branch', `--set-upstream-to=origin/${publication.branch}`, localBranch]);
  delivery.pushedHead = head;
  await save();
  await authorize();
  if (delivery.pendingPush?.head === head)
    operation.previousHeadSha = delivery.pendingPush.previousHead;
  if (delivery.commitOnly && delivery.pullRequest && !delivery.contentUpdate) {
    // verify the exact pr and new head without restoring metadata removed by collaborators.
    await provider.inspect(operation);
  } else await provider.publish(operation);
  delete delivery.pushOutcome;
  delete delivery.commitOnly;
  delete delivery.pendingPush;
  delete delivery.contentUpdate;
  delete delivery.contentUpdateAttempted;
  delivery.reconciled = true;
  await save();
}
