import { Value } from 'typebox/value';
import { mergeReadinessSchema } from '../../../tools/dispatch/response-schema.ts';
import mergeReadinessCard from '../../../channels/github/presentation/merge-readiness.ts';
import { nativeObject } from '../../../utils/native-object.ts';
import composeResponseBlocks from '../../../channels/github/presentation/response-blocks.ts';

export const responseInstructions =
  'For a combined task reply, use dispatch response in Codex (the supplied dispatchRuntime) or agent_system_dispatch action response in OpenClaw. Supply any additional prose as blocks of {section, markdown}; section defaults to work. Omit blocks when there is no additional text. The read-only composer gathers this turn’s existing presentation output and orders assessment, its public reply, work, delivery and debug. Preserve authored prose placement within a section; put prose around a PR in delivery blocks when needed. Reproduce its complete presentation in the final reply, without reordering or paraphrasing. Text written afterwards must remain visible as an addendum; never discard it because it was not composed. This is best-effort formatting, never a prerequisite for work or publication. If unavailable, assemble available output directly, keep all prose and exact public replies, and put debug last. Never repeat external effects to recover presentation.';

/** consume display fields only; history is never authority to perform an effect. */
export function taskResponseOutput(value: unknown): unknown[] {
  if (!nativeObject(value)) return [];
  if (value.status === 'response-composed')
    return Array.isArray(value.responseAdditions) ? value.responseAdditions : [];
  const candidates = Array.isArray(value.responseBlocks) ? value.responseBlocks : [];
  const available = candidates.filter(
    (block) =>
      typeof block === 'string' || (nativeObject(block) && typeof block.markdown === 'string'),
  );
  const malformed =
    value.responseBlocks !== undefined &&
    (!Array.isArray(value.responseBlocks) || available.length !== candidates.length);
  const fallback =
    typeof value.presentation === 'string' && value.presentation.trim()
      ? [{ section: 'work', markdown: value.presentation }]
      : [];
  // retain readable fragments even when their siblings are malformed; never inspect headings.
  const blocks: unknown[] = available.length ? [...available] : fallback;
  if (malformed)
    blocks.push({
      section: 'work',
      markdown:
        'Some presentation blocks were unavailable. Available text is preserved; underlying work is unchanged.',
    });
  for (const notice of [value.notice, ...(Array.isArray(value.notices) ? value.notices : [])]) {
    if (!nativeObject(notice) || typeof notice.message !== 'string') continue;
    if (
      blocks.some(
        (block) =>
          nativeObject(block) &&
          typeof block.markdown === 'string' &&
          block.markdown.includes(notice.message as string),
      )
    )
      continue;
    const affected = blocks.findLast((block) => nativeObject(block) && block.section !== 'debug');
    blocks.push({
      section: nativeObject(affected) ? affected.section : 'work',
      markdown: notice.message,
    });
  }
  return blocks;
}

export async function taskResponse(
  runtime: 'codex' | 'openclaw',
  authored: readonly unknown[],
  history?: () => AsyncIterable<unknown>,
  {
    debug = false,
    render = composeResponseBlocks,
  }: { debug?: boolean; render?: typeof composeResponseBlocks } = {},
) {
  const blocks: unknown[] = [];
  let incomplete = !history;
  try {
    if (history)
      for await (const output of history()) {
        for (const block of taskResponseOutput(output)) {
          if (
            !debug &&
            nativeObject(block) &&
            block.section === 'debug' &&
            typeof block.source === 'string' &&
            block.source.startsWith('merge-readiness:')
          )
            continue;
          blocks.push(block);
        }
      }
  } catch {
    incomplete = true;
  }
  const additions = authored.flatMap((block): unknown[] => {
    if (!nativeObject(block) || !('mergeReadiness' in block)) return [block];
    const pr = block.mergeReadiness;
    const source =
      nativeObject(pr) && typeof pr.url === 'string'
        ? 'merge-readiness:' + pr.url.toLowerCase()
        : undefined;
    if (!Value.Check(mergeReadinessSchema, pr))
      return [
        {
          section: 'delivery',
          source,
          markdown: 'Merge readiness unconfirmed: incomplete PR evidence.',
        },
        { section: 'debug', source, markdown: '' },
      ];
    return [
      { section: 'delivery', source, markdown: mergeReadinessCard(pr) },
      {
        section: 'debug',
        source,
        markdown:
          debug && pr.mergeStateStatus === 'BLOCKED'
            ? '> ## 🔬 DEBUG\n>\n> GitHub mergeStateStatus: `BLOCKED`'
            : '',
      },
    ];
  });
  blocks.push(...additions);
  let presentation: string;
  try {
    presentation = render(blocks);
  } catch {
    incomplete = true;
    presentation = composeResponseBlocks(blocks);
  }
  if (incomplete)
    presentation +=
      '\n\nPresentation history or formatting was incomplete; available output is preserved. Underlying work is unchanged.';
  return {
    runtime,
    status: 'response-composed' as const,
    presentation,
    incomplete,
    responseAdditions: additions,
    instructions:
      'Show this complete Markdown in the final reply. Preserve additional text written afterwards as an addendum. This read-only result does not establish visible delivery or authorize any effect. Missing output may be supplied directly from native conversation; never repeat work or publication for formatting.',
  };
}
