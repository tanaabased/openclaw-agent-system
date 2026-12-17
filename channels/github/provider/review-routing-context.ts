import readItemContext from './read-item-context.ts';
import {
  githubResponsePositiveInteger,
  githubResponseRecord,
  githubResponseString,
} from './work-event-normalization.ts';
import type GitHubWorkEventApiClient from './work-event-api-client.ts';
import type { RoutingMetadata } from './routing-metadata.ts';

export interface ReviewRoutingContext {
  source: string;
  linkedIssue?: { source: string; title: string; metadata?: RoutingMetadata };
  linkedIssueNumber?: number;
  linkedIssueStatus: 'unique' | 'missing' | 'ambiguous' | 'unavailable';
}

export default async function reviewRoutingContext(
  api: Pick<GitHubWorkEventApiClient, 'request'>,
  owner: string,
  name: string,
  number: number,
): Promise<ReviewRoutingContext> {
  const source = `https://github.com/${owner}/${name}/pull/${number}`;
  let linkedIssueNumber: number | undefined;
  // Provider links, not arbitrary URLs or instructions in the PR body, select metadata.
  try {
    const response = await api.request(
      [
        'graphql',
        '-f',
        `query=query($owner:String!,$name:String!,$number:Int!){
          repository(owner:$owner,name:$name){
            pullRequest(number:$number){
              closingIssuesReferences(first:2,userLinkedOnly:true){...links}
              closing:closingIssuesReferences(first:2){...links}
            }
          }
        }
        fragment links on IssueConnection {
          nodes{number repository{name owner{login}}}
          pageInfo{hasNextPage}
        }`,
        '-f',
        `owner=${owner}`,
        '-f',
        `name=${name}`,
        '-F',
        `number=${number}`,
      ],
      'review linked issues',
    );
    const envelope = githubResponseRecord(response.value, 'review linked issues');
    if (envelope.errors) throw new Error('review-linked-issues-unavailable');
    const data = githubResponseRecord(envelope.data, 'review linked issue data');
    const repo = githubResponseRecord(data.repository, 'review repository');
    const pr = githubResponseRecord(repo.pullRequest, 'review pull request');
    const links = githubResponseRecord(pr.closingIssuesReferences, 'review linked issues');
    const page = githubResponseRecord(links.pageInfo, 'review linked issue page');
    if (!Array.isArray(links.nodes) || typeof page.hasNextPage !== 'boolean')
      throw new Error('review-linked-issues-unavailable');
    if (links.nodes.length > 1 || page.hasNextPage)
      return { source, linkedIssueStatus: 'ambiguous' };
    // Keyword closures supply display numbers only, never routing metadata.
    const explicit = links.nodes.length === 1;
    let node = links.nodes[0];
    if (!explicit) {
      const missing = { source, linkedIssueStatus: 'missing' } as const;
      if (!pr.closing) return missing;
      const closing = githubResponseRecord(pr.closing, 'review closing issues');
      const info = githubResponseRecord(closing.pageInfo, 'review closing issue page');
      if (!Array.isArray(closing.nodes) || closing.nodes.length !== 1 || info.hasNextPage !== false)
        return missing;
      node = closing.nodes[0];
    }
    const issue = githubResponseRecord(node, 'review linked issue');
    const issueRepo = githubResponseRecord(issue.repository, 'linked issue repository');
    const issueOwner = githubResponseString(
      githubResponseRecord(issueRepo.owner, 'linked issue owner').login,
      'linked issue owner',
    );
    const issueName = githubResponseString(issueRepo.name, 'linked issue repository');
    const issueNumber = githubResponsePositiveInteger(issue.number, 'linked issue number');
    if (
      issueOwner.toLowerCase() === owner.toLowerCase() &&
      issueName.toLowerCase() === name.toLowerCase()
    )
      linkedIssueNumber = issueNumber;
    if (!explicit) return { source, linkedIssueStatus: 'missing', linkedIssueNumber };
    const context = await readItemContext(
      api,
      issueOwner,
      issueName,
      issueNumber,
      'issue',
      true,
      false,
      true,
    );
    return {
      source,
      linkedIssueStatus: 'unique',
      linkedIssueNumber,
      linkedIssue: {
        source: `https://github.com/${issueOwner}/${issueName}/issues/${issueNumber}`,
        title: context.title,
        metadata: context.routingMetadata,
      },
    };
  } catch {
    return {
      source,
      linkedIssueStatus: 'unavailable',
      ...(linkedIssueNumber !== undefined ? { linkedIssueNumber } : {}),
    };
  }
}
