import { commentPublicationTarget } from '../../channels/github/publication/comment-publisher.ts';

export function replyPublicationKey(publisher: string, publication: string | undefined) {
  if (!publication || !publisher) throw new Error('reply-publication-invalid');
  return { publisher, target: commentPublicationTarget(JSON.parse(publication)) };
}

export const replyPublicationReserved = 'reply-publication-reserved';
