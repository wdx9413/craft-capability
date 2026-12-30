import { browserObservation, browserOutcome } from '../shared/browser-observation.mts';
import { createHash } from 'node:crypto';
import { readTraces, type TraceEvent } from 'craft-common-base/trace';

const hash = (data:unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const hex = (s:unknown,n=64) => typeof s==='string' && s.length===n && /^[a-f0-9]+$/u.test(s) ? s : null;
const tag = (s:unknown,list:string[]) => typeof s==='string' && list.includes(s) ? s : null;
const choices = ['reuse','extend','create','simplify','guard','ask','defer'];
const stages = ['deployment','runtime','reproduction','followUp'];
const commands = ['browser','trace-start','trace-end','classify','decision','verify','review','map','qa','observe','retire','use','feedback','hook-recall',
  'search','slim','expand','compress','impact','outline','read','bash-guard','stop-gate','write-guard',
  'PreToolUse','PostToolUse','UserPromptSubmit','SessionEnd','PreInvocation','session-start','measure'];
const plugins = ['craft-context','craft-codebase','craft-slim','craft-super-code','craft-datasec','craft-usage'];

// Explicit projection: no argv, repository names, arbitrary metrics, notes or user input.
function project(e:TraceEvent) {
  const m=e.metrics, l=e.link;
  const cmd=tag(e.cmd,commands) ?? 'other';
  const decision=cmd==='decision' ? {
    selected:tag(m.selected,choices),reason:tag(m.reason,['existing','missing','scope','risk','authorization','regression','cost','correction']),
    alternatives:choices.filter(c=>Array.isArray(m.alternatives) && m.alternatives.includes(c)),
  } : null;
  const browser=cmd==='browser' && e.plugin==='craft-super-code' ? browserObservation(m) : null;
  return {browser,candidate:null as string|null,at:new Date(e.at).toISOString(),plugin:tag(e.plugin,plugins),cmd,host:tag(e.host,['cli','claude','codex','antigravity']),
    outcome:tag(e.outcome,['ok','fail','error','denied','stale','skipped','duplicate','tripped','asked']),
    ms:browser ? null : e.duration_ms,session:hex(l?.session,24),traceId:hex(l?.traceId,32),spanId:hex(l?.spanId,16),parentSpanId:hex(l?.parentSpanId,16),
    environment:hex(l?.environment),goal:hex(l?.goal,24),artifact:hex(m.artifact_ref),evidence:hex(m.evidence_ref),
    shown:[m.displayed_count,m.host_hit_count].some(n=>typeof n==='number' && n>0),
    recall:hex(m.recall_ref),use:hex(m.use_ref),decision,
    stage:tag(m.stage,[...stages,'configuration','migration','merge','push']),target:hex(m.target_ref),
    result:tag(m.result,['pass','fail','blocked','unknown','paused','not-run']),
    fromVerify:m.from_verify===true, feedback:tag(m.feedback_outcome,['hit','fail','misleading','unknown']),
    cost:typeof m.cost_usd==='number' && Number.isFinite(m.cost_usd) && m.cost_usd>=0 ? m.cost_usd : null,
    tokens:typeof m.measured_tokens==='number' && Number.isSafeInteger(m.measured_tokens) && m.measured_tokens>=0 ? m.measured_tokens : null};
}
type Row=ReturnType<typeof project>;

// The same managed task may resume on another host. Only exact evidence
// references within that task and goal can span runs.
function learningCounts(rows:Row[]) {
  const displayed=new Set<string>(), adopted=new Set<string>(), verified=new Set<string>();
  const feedback=new Set<string>(), settled=new Set<string>(), misleading=new Set<string>();
  for(const row of rows) {
    const ok=row.outcome==='ok', context=row.plugin==='craft-context';
    if(context && ok && (row.cmd==='hook-recall'||row.cmd==='search') && row.shown && row.recall)
      displayed.add(row.recall);
    if(!row.use) continue;
    if(context && ok && row.cmd==='use' && row.recall && displayed.has(row.recall)) adopted.add(row.use);
    if(!adopted.has(row.use)) continue;
    if(row.plugin==='craft-super-code' && row.cmd==='verify' && ok) verified.add(row.use);
    if(context && row.cmd==='feedback' && row.feedback && (ok || row.outcome==='stale')) {
      feedback.add(row.use);
      if(row.feedback==='misleading') misleading.add(row.use);
      if(ok && row.fromVerify && row.feedback==='hit' && verified.has(row.use)) settled.add(row.use);
    }
  }
  return {displayed:displayed.size,adopted:adopted.size,verified:verified.size,feedback:feedback.size,
    settled:settled.size,misleading:misleading.size};
}

function summarize(task:string,run:string|null,rows:Row[]) {
  const observed = new Map<string,Row>();
  let accepted:string|null=null;
  let tested:string|null=null;
  for(const row of rows) {
    const ok=row.outcome==='ok';
    if(row.plugin!=='craft-super-code') continue;
    if(row.cmd==='verify') {
      tested=ok ? row.artifact : null;
    }
    if(['map','retire','classify'].includes(row.cmd)) tested=null;
    if(['map','verify','retire','classify','qa'].includes(row.cmd)) {
      accepted=row.cmd==='qa' && ok && tested===row.artifact ? row.artifact : null;
      observed.clear();
    }
    if(row.cmd==='observe' && row.stage) {
      const index=stages.indexOf(row.stage);
      for(const key of stages.slice(Math.max(index,0))) observed.delete(key);
      if(index>=0 && row.artifact===accepted && row.target && row.evidence && ok && row.result==='pass'
        && stages.slice(0,index).every(key=>observed.get(key)?.target===row.target)) observed.set(row.stage,row);
    }
  }
  const environments=new Set(rows.filter(r=>r.cmd!=='trace-end').map(r=>r.environment));
  const stable=Boolean(run && environments.size===1 && !environments.has(null));
  const {displayed,adopted,verified,feedback}=learningCounts(rows);
  const funnel=run ? {displayed,adopted,verified,feedback} : null;
  const metered=rows.filter(r=>r.cmd==='measure' && r.plugin==='craft-super-code');
  return {task,run,stable,funnel,plugins:new Set(rows.map(r=>r.plugin).filter(Boolean)).size,
    costUsd:run && metered.length===1 ? metered[0]!.cost : null,
    measuredTokens:run && metered.length===1 ? metered[0]!.tokens : null,
    chainObserved:stable && !!accepted && observed.size===stages.length,rows};
}

export function timeline(hours:number,env:NodeJS.ProcessEnv,nowMs=Date.now()) {
  if(!Number.isInteger(hours)||hours<1||hours>720) throw Error('Invalid window');
  const diagnostics={duplicates:0,unavailable:0,malformed:0};
  const from=nowMs-hours*3600000;
  const events=readTraces({days:hours/24,repoRoot:process.cwd(),env,nowMs,diagnostics})
    .filter(e=>Date.parse(e.at)>=from);
  // Session intervals are report-only. Never grant execution or read access from a trace.
  const closed=new Set<string>();
  const intervals=new Map<string,{task:string;run:string;until:number;environment:string;traceId:string}>();
  const groups=new Map<string,Row[]>();
  const work=new Map<string,{task:string;goal:string|null;runs:Set<string>;rows:Row[]}>();
  const uses=new Set<string>();
  const cases=new Map<string,{source:string;kind:string;reason:string}>();
  let attributed=0,bound=0, conflicts=0,withRun=0, sessionOnly=0;
  for(const e of events) {
    let task=hex(e.metrics.task_hash,24), run=hex(e.link?.run,24);
    if(e.link?.binding==='conflict' || (run && closed.has(run))) { conflicts++; continue; }
    const row=project(e);
    const scope=hex(e.link?.scope,24);
    const keyScope=scope && row.session && row.host && scope+row.session+row.host;
    if(keyScope) {
      const time=Date.parse(e.at);
      const active=intervals.get(keyScope);
      const opening=row.plugin==='craft-super-code' && row.cmd==='trace-start';
      const closing=row.plugin==='craft-super-code' && row.cmd==='trace-end';
      if(active && time>=active.until) intervals.delete(keyScope);
      if(active && time<active.until) {
        if((task && task!==active.task) || (run && run!==active.run) ||
            (row.environment && row.environment!==active.environment)) {
          conflicts++;
          intervals.delete(keyScope);
          continue;
        }
        if(run===active.run && !row.environment) row.environment=active.environment;
        if(!run && !closing) {
          task=active.task;
          run=active.run;
          row.environment=active.environment;
          row.traceId=active.traceId;
          attributed++;
        }
      }
      if(opening && task && run && row.environment && row.traceId)
        intervals.set(keyScope,{task,run,environment:row.environment,traceId:row.traceId,until:time+7200000});
      if(closing && run) {
        closed.add(run);
        intervals.delete(keyScope);
      }
    }
    if(run && closed.has(run) && row.cmd!=='trace-end') { conflicts++; continue; }
    if(row.cmd==='browser' && (!row.browser || browserOutcome(row.browser)!==row.outcome)) {
      diagnostics.malformed++;
      continue;
    }
    if(!task) {
      if(e.link?.session) sessionOnly++;
      continue;
    }
    const key=task+(run??'');
    const rows=groups.get(key)??[];
    if(run && rows.length && rows[0]!.goal!==row.goal) {
      conflicts++;
      continue;
    }
    bound++;
    if(run) withRun++;
    rows.push(row);
    groups.set(key,rows);
    const identity=task+(row.goal ? 'goal'+row.goal : 'run'+run);
    if(run) {
      const item=work.get(identity)??{task,goal:row.goal,runs:new Set<string>(),rows:[] as Row[]};
      item.runs.add(run);
      item.rows.push(row);
      work.set(identity,item);
    }
    if(run && row.plugin==='craft-context' && row.cmd==='use' && row.outcome==='ok' && row.use) uses.add(identity+row.use);
    const misleading=row.plugin==='craft-context' && row.cmd==='feedback' && row.feedback==='misleading'
      && (row.outcome==='ok' || row.outcome==='stale') && row.use && uses.has(identity+row.use);
    const delivery=row.plugin==='craft-super-code';
    const mismatch=row.browser?.readback==='mismatch' && row.outcome==='fail';
    const reason=mismatch ? 'browser-mismatch' : misleading ? 'misleading' : delivery && row.decision?.reason==='correction' && row.outcome==='ok' ? 'correction':
      delivery && ['verify','qa','observe'].includes(row.cmd) && row.outcome==='fail' ? row.cmd : null;
    if(reason && run && e.eventId) {
      const source=hash([task,run,e.eventId,reason]);
      row.candidate=source;
      cases.set(source,{source,kind:reason==='misleading'?'counterexample':'regression',reason});
    }
  }
  const runs=Array.from(groups,([key,rows])=>summarize(key.slice(0,24),key.slice(24)||null,rows));
  const measured=runs.filter(r=>r.run);
  const observations=runs.flatMap(r=>r.rows.flatMap(row=>row.browser ? [row.browser] : []));
  const browser={observed:observations.length, fallback:observations.filter(o=>o.route==='ego-mcp').length,
    reused:observations.filter(o=>o.login==='reused').length, toolBlocked:observations.filter(o=>o.readback==='tool-blocked').length,
    loginRequired:observations.filter(o=>o.login==='required').length, mismatch:observations.filter(o=>o.readback==='mismatch').length,
    pageUnavailable:observations.filter(o=>o.readback==='page-unavailable').length,
    unconfirmed:observations.filter(o=>o.readback==='unconfirmed').length,
    matched:observations.filter(o=>o.readback==='matched').length};
  const learning=learningCounts([]);
  const goals=[];
  for(const {task,goal,runs,rows} of work.values()) {
    const counts=learningCounts(rows);
    for(const key of Object.keys(counts) as (keyof typeof counts)[]) learning[key]+=counts[key];
    if(goal) goals.push({goal,task,runs:runs.size,...counts});
  }
  const quality={learning,browser,runs:measured.length,stable:measured.filter(r=>r.stable).length,
    billed:measured.filter(r=>r.costUsd!==null).length,metered:measured.filter(r=>r.measuredTokens!==null).length,
    ...diagnostics,total:events.length,bound,attributed,withRun,sessionOnly,conflicts,
    multiPlugin:runs.filter(r=>r.run && r.plugins>1).length,chains:runs.filter(r=>r.chainObserved).length};
  return {format:'craft.timeline',from,to:nowMs,quality,runs,goals,cases:[...cases.values()],
    events:{truncatedLog:Boolean(conflicts || diagnostics.malformed || diagnostics.unavailable)},advisory:true};
}

// Local OTLP JSON only. Preserve actual parent links. Unknown parents are never guessed.
export function traceExport(report:ReturnType<typeof timeline>,mode?:string) {
  if(!mode) return report;
  const {from,to,quality,events,advisory}=report;
  if(mode==='quality') return {format:'craft.quality',from,to,quality,advisory};
  if(mode==='cases') return {from,to,events,cases:report.cases,advisory};
  if(mode!=='otel') throw Error('Unknown export');
  const spans=[];
  for (const group of report.runs) for (const row of group.rows) {
    if(!row.traceId || !row.spanId) continue;
    const end=BigInt(Date.parse(row.at))*1000000n;
    const attributes=Object.entries({'craft.task':group.task,'craft.run':group.run,'craft.outcome':row.outcome,
      'craft.timing':row.ms===null?'observation':null,
      'craft.browser.route':row.browser?.route??null,'craft.browser.reason':row.browser?.reason??null,
      'craft.browser.login':row.browser?.login??null,'craft.browser.action':row.browser?.action??null,
      'craft.browser.readback':row.browser?.readback??null,'craft.host':row.host,'craft.plugin':row.plugin,'craft.environment':row.environment})
      .filter(([,value])=>value!==null).map(([key,stringValue])=>({key,value:{stringValue}}));
    spans.push({traceId:row.traceId,spanId:row.spanId,...(row.parentSpanId && {parentSpanId:row.parentSpanId}),
      name:row.cmd,kind:1,startTimeUnixNano:String(end-BigInt(Math.round((row.ms??0)*1000000))),endTimeUnixNano:String(end),attributes});
  }
  return {resourceSpans:[{resource:{attributes:[{key:'service.name',value:{stringValue:'craft-plugins'}}]},
    scopeSpans:[{scope:{name:'craft-usage'},spans}]}]};
}
