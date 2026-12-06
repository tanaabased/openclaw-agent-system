import { isDeepStrictEqual } from 'node:util';
import type DispatchStore from '../dispatch/dispatch-state.ts';
import type { DispatchState, SharedDispatchRecord } from '../dispatch/dispatch-state.ts';
import type { RetirementEffect } from './retirement-effects.ts';
import type { FeedbackProvider } from '../feedback/feedback-provider.ts';
import type IssueDeliveryProvider from '../../../channels/github/publication/issue-delivery.ts';
import type { IssueDeliveryInput } from '../../../channels/github/publication/issue-delivery.ts';
import GitHubNotificationCommentPublisher, {
  type GitHubNotificationCommentPublicationInput,
} from '../../../channels/github/publication/comment-publisher.ts';
import redactFeedback from '../feedback/feedback-redaction.ts';
import workflowFailure from '../workflow-failure.ts';
import reviewPublisher from '../../../channels/github/publication/review-publisher.ts';

/** recovery has no write route: absent or changed evidence retains only the original receipt. */
interface Providers {
  comments(): Promise<
    Pick<FeedbackProvider, 'identity' | 'getRepository' | 'findOwnIssueComment' | 'replies'>
  >;
  delivery(): Promise<Pick<IssueDeliveryProvider, 'client' | 'retirementOutcome'>>;
  review?: Parameters<typeof reviewPublisher>[1]['connect'];
}

async function observe(effect: RetirementEffect, input: Providers) {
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
    return settled ? undefined : 'retirement-effect-unconfirmed';
  } catch (error) {
    return workflowFailure(error, 'retirement-effect-observation-unavailable').code;
  }
}

/** Settle only the observed version of a receipt. A simultaneous replacement belongs to its own observer. */
export default async function reconcileRetirementEffects<R extends SharedDispatchRecord>(
  store: DispatchStore<R>,
  snapshot: Pick<DispatchState<R>, 'retirementEffects' | 'resetGeneration'>,
  providers: Providers,
) {
  for (const effect of snapshot.retirementEffects ?? []) {
    const code = await observe(effect, providers);
    await store.exclusive(async (state, save) => {
      if (snapshot.resetGeneration !== state.resetGeneration)
        throw new Error('notification-reset-stale-operation');
      const index = state.retirementEffects?.findIndex((entry) => entry.id === effect.id) ?? -1;
      if (index < 0 || !isDeepStrictEqual(state.retirementEffects![index], effect)) return;
      if (code === undefined) {
        state.retirementEffects!.splice(index, 1);
        if (!state.retirementEffects!.length) delete state.retirementEffects;
      } else {
        if (effect.code === code) return;
        state.retirementEffects![index]!.code = code;
      }
      await save();
    });
  }
}
