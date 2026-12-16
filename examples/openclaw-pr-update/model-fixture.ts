import { createPRExampleScenario } from '../openclaw-pr-journey/model-fixture.ts';

export const prUpdateExampleScenario = createPRExampleScenario('openclaw-pr-update', {
  createDraft: true,
  closeIssue: false,
});
