import { isDeepStrictEqual } from 'node:util';
import type DispatchStore from '../dispatch/dispatch-state.ts';
import type { SharedDispatchRecord } from '../dispatch/dispatch-state.ts';
import type { RetirementEffect } from './retirement-effects.ts';
import type { FeedbackProvider } from '../feedback/feedback-provider.ts';
import type IssueDeliveryProvider from '../../../channels/github/publication/issue-delivery.ts';
import type { IssueDeliveryInput } from '../../../channels/github/publication/issue-delivery.ts';
import GitHubNotificationCommentPublisher, {
  type GitHubNotificationCommentPublicationInput,
} from '../../../channels/github/publication/comment-publisher.ts';
import redactFeedback from '../feedback/feedback-redaction.ts';
import workflowFailure, { workflowFailureStep } from '../workflow-failure.ts';
import reviewPublisher from '../../../channels/github/publication/review-publisher.ts';

/** recovery has no write route: absent or changed evidence retains only the original receipt. */
export default async function reconcileRetirementEffects(input: {
  effects: RetirementEffect[];
  comments(): Promise<
    Pick<FeedbackProvider, 'identity' | 'getRepository' | 'findOwnIssueComment' | 'replies'>
  >;
  delivery(): Promise<Pick<IssueDeliveryProvider, 'client' | 'retirementOutcome'>>;
  review?: Parameters<typeof reviewPublisher>[1]['connect'];
  save(): Promise<void>;
}) {
  for (const effect of [...input.effects]) {
    try {
      let settled = false;
      if (effect.kind === 'review') {
        if (!input.review) throw new Error('retirement-review-provider-required');
        const provider = await input.review();
        if (provider.identity.nodeId !== effect.accountId)
          throw new Error('retirement-effect-account-changed');
        settled = Boolean(
          await reviewPublisher(JSON.parse(effect.publication), {
            connect: async () => provider,
            redactText: redactFeedback,
            authorize: () => ({ authorized: true }),
            exclusive: async (_key, run) => run(),
          }).reconcile(),
        );
      } else if (effect.kind === 'delivery') {
        const provider = await input.delivery();
        if (provider.client.identity.nodeId !== effect.accountId)
          throw new Error('retirement-effect-account-changed');
        settled = await provider.retirementOutcome(
          JSON.parse(effect.publication) as IssueDeliveryInput,
          effect,
        );
      } else {
        const provider = await input.comments();
        if (provider.identity.nodeId !== effect.accountId)
          throw new Error('retirement-effect-account-changed');
        const publication = JSON.parse(
          effect.publication,
        ) as GitHubNotificationCommentPublicationInput;
        const { item } = publication;
        const repository = await provider.getRepository(item.repositoryOwner, item.repositoryName);
        if (repository.nodeId !== item.repositoryNodeId)
          throw new Error('retirement-effect-repository-changed');
        const publisher = new GitHubNotificationCommentPublisher({
          redactText: redactFeedback,
          authorize: () => ({ authorized: true }),
          exclusive: async (_key, run) => run(),
          connect: () => ({
            commenterLogin: effect.commenterLogin,
            client: {
              createIssueComment: async () => {
                throw new Error('retirement-effect-write-forbidden');
              },
              findOwnIssueComment: (owner, name, number, marker) =>
                effect.reviewRoot
                  ? provider.replies.find(owner, name, number, effect.reviewRoot, marker)
                  : provider.findOwnIssueComment(owner, name, number, marker),
            },
          }),
        });
        settled = Boolean(await publisher.reconcile(publication));
      }
      if (settled)
        input.effects.splice(
          input.effects.findIndex((entry) => entry.id === effect.id),
          1,
        );
      else effect.code = 'retirement-effect-unconfirmed';
    } catch (error) {
      effect.code = workflowFailure(error, 'retirement-effect-observation-unavailable').code;
    }
    await input.save();
  }
}

export async function reconcileStoredRetirementEffects<R extends SharedDispatchRecord>(
  store: DispatchStore<R>,
  providers: Omit<Parameters<typeof reconcileRetirementEffects>[0], 'effects' | 'save'>,
  signal: AbortSignal,
) {
  const snapshot = await store.transaction(async (state) => state, { signal });
  return reconcileRetirementSnapshot(
    store,
    snapshot.resetGeneration,
    snapshot.retirementEffects ?? [],
    providers,
    signal,
  );
}

export async function reconcileRetirementSnapshot<R extends SharedDispatchRecord>(
  store: DispatchStore<R>,
  generation: string | undefined,
  receipts: RetirementEffect[],
  providers: Omit<Parameters<typeof reconcileRetirementEffects>[0], 'effects' | 'save'>,
  signal: AbortSignal,
) {
  for (const receipt of receipts) {
    if (receipt.kind === 'review' && !providers.review) continue;
    signal.throwIfAborted();
    const effects = [structuredClone(receipt)];
    await reconcileRetirementEffects({
      ...providers,
      effects,
      save: () =>
        workflowFailureStep('retirement-effect-checkpoint', () =>
          store.checkpoint(
            generation,
            (state) => {
              const pending = state.retirementEffects;
              const index = pending?.findIndex((entry) => entry.id === receipt.id) ?? -1;
              if (!pending || index < 0 || !isDeepStrictEqual(pending[index], receipt)) return;
              if (effects.length) pending[index] = effects[0]!;
              else pending.splice(index, 1);
              if (!pending.length) delete state.retirementEffects;
            },
            signal,
          ),
        ),
    });
  }
}
