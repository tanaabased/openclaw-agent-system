import { Type, type Static } from 'typebox';
import { feedbackSourceEventSchema, feedbackSourceStateSchema } from './feedback-state.ts';
const text = Type.String({ minLength: 1, maxLength: 4096 });
const hash = Type.String({ pattern: '^[a-f0-9]{64}$' });
export const feedbackEventSchema = Type.Object(
  {
    ...feedbackSourceEventSchema.properties,
    mismatchAcknowledgment: Type.Optional(
      Type.Object(
        {
          callId: text,
          requestDigest: hash,
          turnId: text,
        },
        { additionalProperties: false },
      ),
    ),
    attempt: Type.Optional(
      Type.Object(
        {
          id: hash,
          sourceThreadId: Type.Optional(text),
          sourceTurnId: text,
          beforeTurnId: text,
          turnId: Type.Optional(text),
          request: Type.Object(
            {
              threadId: text,
              prompt: Type.String({ minLength: 1 }),
              model: Type.Optional(text),
              thinking: Type.Optional(text),
            },
            { additionalProperties: false },
          ),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);
export const codexFeedbackSchema = Type.Object(
  {
    ...feedbackSourceStateSchema.properties,
    events: Type.Array(feedbackEventSchema),
  },
  { additionalProperties: false },
);
export type FeedbackEvent = Static<typeof feedbackEventSchema>;
export type CodexFeedback = Static<typeof codexFeedbackSchema>;

/** An inactive source keeps its attempt as evidence, outside the delivery queue. */
export function stopInactiveFeedback(events: FeedbackEvent[], nodeId?: string) {
  for (const event of events) {
    if (
      (nodeId && event.nodeId !== nodeId) ||
      event.mismatchAcknowledgment ||
      !['queued', 'prepared', 'running'].includes(event.phase)
    )
      continue;
    event.phase = 'blocked';
    event.code = 'feedback-source-inactive';
  }
}
