import { Type, type Static } from 'typebox';

/** A registration belongs to one runtime, workspace and agent. Bind its cutoff to the receiver. */
export const reviewBaselineSchema = Type.Object(
  {
    login: Type.String({ minLength: 1 }),
    at: Type.Integer({ minimum: 0 }),
    source: Type.Union([Type.Literal('activation'), Type.Literal('upgrade')]),
  },
  { additionalProperties: false },
);
export type ReviewBaseline = Static<typeof reviewBaselineSchema>;

export function reviewBaseline(
  login: string,
  previous: ReviewBaseline | undefined,
  at: number,
  source: ReviewBaseline['source'],
): ReviewBaseline {
  login = login.toLowerCase();
  return previous?.login === login ? previous : { login, at, source };
}
