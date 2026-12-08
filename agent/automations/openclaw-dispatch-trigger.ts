import workflowNotice from '../workflow-notice.ts';

/** Use the same pre-model condition and bounded diagnostics for both GitHub coordinators. */
export default function openClawDispatchTrigger(
  input: { action: 'check' } | { action: 'review'; operation: 'check' },
) {
  const scan = input.action === 'review' ? 'Review requests' : 'Issue assignments';
  const fallback = workflowNotice({ event: 'failure', scan, changed: true }).message;
  const busy = workflowNotice({
    event: 'failure',
    scan,
    changed: true,
    code: 'private-state-file-lock-busy',
  }).message;
  return [
    'function unwrap(v){if(typeof v === "string")return unwrap(JSON.parse(v));if(v.output)return unwrap(v.output);if(v.content)return unwrap(v.content.filter(x=>x.type==="text").map(x=>x.text).join("\\n"));return v;}',
    'let stage="dispatch"; const started=Date.now();',
    'try {',
    'stage="dispatch";',
    `const d=unwrap(await agent_system_dispatch(${JSON.stringify(input)}));`,
    'if(d?.status==="busy" && d.code==="private-state-file-lock-busy") throw d;',
    'if (!d || d.status!=="ready" || typeof d.changed!=="boolean") throw new Error("dispatch-condition-invalid");',
    'const message=d.changed && d.outcome==="failed" ? d.notice?.message??d.presentation : undefined;',
    'json({fire:d.changed===true,...(message && {message}),state:{status:d.status,outcome:d.outcome,more:d.more,code:d.code,diagnostic:d.diagnostic,obstacles:d.obstacles}});',
    '} catch (error) { const code=[error?.code,error?.message].find(value=>typeof value==="string" && /^(?:intake|dispatch|review|feedback|continuation|github|automation|private-state)-[a-z0-9-]{1,100}$/.test(value))??stage+"-condition-failed";',
    'const o=error?.origin,c=error?.contention,ops=["intake-observation","occurrence-registration","intake-commit","dispatch-commit","dispatch-reconcile","delivery-checkpoint","continuation-checkpoint"];',
    'const lock=code==="private-state-file-lock-busy" && o?.source==="private-state-file-lock" && ["reentry","local-queue-timeout","filesystem-busy","acquired-after-deadline"].includes(o.reason) && Number.isSafeInteger(o.elapsedMs) && o.elapsedMs>=0 ? {operation:ops.includes(c?.operation)?c.operation:"unknown",reason:o.reason,elapsedMs:o.elapsedMs,...(Number.isSafeInteger(o.budgetMs)&&o.budgetMs>=0&&{budgetMs:o.budgetMs}),holder:ops.includes(c?.holderOperation)?c.holderOperation:"unknown"} : undefined;',
    'const detail=lock?"\\n> - **Lock diagnostic:** "+[lock.operation,lock.reason,lock.elapsedMs+" ms elapsed",lock.budgetMs!==undefined&&lock.budgetMs+" ms budget","holder: "+lock.holder].filter(Boolean).join(" · "):"";',
    `const message=code==="private-state-file-lock-busy" ? ${JSON.stringify(busy)}+detail : ${JSON.stringify(fallback)}+${JSON.stringify('\n> - **Technical detail:** `')}+code+${JSON.stringify('`')};`,
    'json({fire:true,message,state:{status:code.endsWith("-busy")?"busy":"failed",stage,code,diagnostic:{...(lock&&{lock}),phase:stage,elapsedMs:Math.max(0,Date.now()-started),reason:["AbortError","TimeoutError","TypeError","SyntaxError"].includes(error?.name)?error.name:code}}}); }',
  ].join('\n');
}
