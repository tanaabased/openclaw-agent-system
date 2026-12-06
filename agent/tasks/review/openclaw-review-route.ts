import type DiscoveryBudget from '../../discovery-budget.ts';
import type GitHubWorkEventClient from '../../../channels/github/provider/work-event-client.ts';
import type { RepositoryScopeDecision } from '../../../channels/github/repository-scope.ts';
import { claimRouteEligibility, readAssignmentClaims } from '../dispatch/assignment-claim.ts';
import type OpenClawAssignmentClaims from '../dispatch/openclaw-assignment-claims.ts';
import type { ReviewAdmission } from './review-admission.ts';
import reviewClaimSource from './review-claim-source.ts';

/** Check placement without registering a claim while CI is still running. */
export default async function reviewRouteAvailable(
  claims: OpenClawAssignmentClaims | undefined,
  client: GitHubWorkEventClient,
  admission: ReviewAdmission,
  route: RepositoryScopeDecision,
  budget: DiscoveryBudget,
) {
  if (admission.origin.kind !== 'request') return true;
  if (!claims) throw new Error('review-claim-store-required');
  if (await budget.read('review-claim-route', () => claimRouteEligibility(claims.store, route)))
    return false;
  if (route.decision !== 'swarm') return true;
  const claimsOnGitHub = await budget.read('review-claim', () =>
    readAssignmentClaims(claims.connect(client), reviewClaimSource(admission)),
  );
  const winner = claimsOnGitHub[0]?.claim;
  return (
    !winner ||
    winner.instanceId ===
      (await budget.read('review-claim-instance', () => claims.store.inspect()))?.instanceId
  );
}
