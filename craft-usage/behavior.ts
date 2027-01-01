import path from 'node:path';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';

const counts = () => ({ sessions:0, users:0, progress:0, answers:0, errors:0,
  assistantApiErrors:0, systemApiErrors:0, codexErrorEvents:0, antigravityErrorMessages:0, retryDelayEvents:0, retryInMs:0,
  correction:0, scopeChange:0, status:0, boundary:0, explanation:0, complexity:0, repeatedQuestions:0, other:0 });

export function automatedRow(row: Record<string, unknown>) {
  return row.isMeta || row.isSidechain || row.isCompactSummary || row.isVisibleInTranscriptOnly
    || row.sourceToolAssistantUUID != null || row.toolUseResult != null;
}

export function claudeUserText(text:string) {
  // Wrappers may precede a real (even one-character) prompt in the same message.
  const body=text.replace(/^(?:<(system-reminder|task-notification)>[\s\S]*?<\/\1>\s*)+/u,'');
  if (/^<(?:command-(?:message|name|args)|local-command-(?:caveat|stdout|stderr)|teammate-message)\b/u.test(body)
      || /^Base directory for this skill:|^This session is being continued from a previous conversation\b/u.test(body)
      || /^\[Request interrupted by user(?: for tool use)?\]$/u.test(body)) return '';
  return body;
}

function intent(text:string) {
  if (/我说的是|理解错了|你搞错|并没有|不是这个意思/u.test(text)) return 'correction';
  if (/再增加|再加一个|另外再|顺便加/u.test(text)) return 'scopeChange';
  if (/做完了|还没做完|进展如何|进度怎么样/u.test(text)) return 'status';
  if (/在哪.*改|什么分支|切.*worktree|什么环境/iu.test(text)) return 'boundary';
  if (/有必要|这么复杂|太复杂|为什么要这个/u.test(text)) return 'complexity';
  if (/为什么|什么原因|干什么|什么意思/u.test(text)) return 'explanation';
  return 'other';
}

// Observation only. Do not export transcripts, question hashes, paths or inferred labels as feedback.
export async function reviewSessions(hours:number, files:string[], now=Date.now()) {
  if (!Number.isInteger(hours) || hours<1 || hours>744 || !files.length || files.length>512) throw Error();
  const hosts = { codex:counts(), claude:counts(), antigravity:counts() };
  let malformed=0, excludedAgents=0, missingTime=0, remaining=512*1024*1024;
  const seen = new Set<string>();
  files=files.map(file=>path.resolve(file).split(path.sep).join('/'));
  const children = new Set<string>();
  for (const file of files) {
    if (!file.endsWith('.jsonl') || fs.lstatSync(file).isSymbolicLink()) throw Error();
    if (file.includes('/subagents/')) children.add(file);
    if (file.includes('/.system_generated/logs/')) {
      const base=file.split('/.system_generated/logs/')[0];
      const folder=base+'/.system_generated/subagents';
      if (fs.existsSync(folder) && fs.lstatSync(folder).isDirectory()) {
        for (const name of fs.readdirSync(folder)) if (/^[a-f0-9-]+\.json$/iu.test(name))
          children.add(base.slice(0,base.lastIndexOf('/'))+'/'+name.slice(0,-5));
      }
    }
  }
  for (const file of new Set(files)) {
    // NTFS file indices can differ only beyond the precision of a JS Number.
    const info=fs.statSync(file,{bigint:true});
    const key=/\/\.system_generated\/logs\/transcript(?:_full)?\.jsonl$/u.test(file)
      ? path.dirname(file) : info.dev+':'+info.ino;
    if (seen.has(key)) continue;
    seen.add(key);
    if (!info.isFile()) throw Error();
    if (children.has(file) || children.has(file.split('/.system_generated/logs/')[0])) { excludedAgents++; continue; }
    if (!info.size) continue;
    const local=counts();
    let host:keyof typeof hosts|undefined;
    const questions=new Set<string>();
    // A Codex session_meta header can identify a child. Bound the probe even for a huge first line.
    const size=Number(info.size);
    const bytes=size>remaining ? 64*1024 : size;
    const stream=fs.createReadStream(file,{encoding:'utf8',end:bytes-1});
    let first=true;
    try {
      for await(const line of createInterface({input:stream,crlfDelay:Infinity})) {
        let row;
        try { row=JSON.parse(line); } catch { malformed++; }
        if (row?.type==='session_meta' && row.payload?.source?.subagent) { excludedAgents++; host=undefined; break; }
        if (first) {
          if ((remaining-=size)<0) throw Error();
          first=false;
        }
        if (!row || automatedRow(row)) continue;
        const p=row.payload;
        const codexError=row.type==='event_msg' && p?.type==='error';
        const systemError=row.type==='system' && row.subtype==='api_error';
        const assistantError=row.type==='assistant' && row.isApiErrorMessage===true;
        const codex=codexError || (row.type==='response_item' && p?.type==='message');
        const claude=systemError || assistantError || (['user','assistant'].includes(row.type) && row.message);
        const agy=['USER_INPUT','PLANNER_RESPONSE','ERROR_MESSAGE'].includes(row.type);
        if (!codex && !claude && !agy) continue;
        const at=Date.parse(row.timestamp ?? row.created_at);
        if (!Number.isFinite(at)) { missingTime++; continue; }
        if (at<now-hours*3600000 || at>now) continue;
        if (codex && !codexError && !['user','assistant'].includes(p.role)) continue;
        const current=codex?'codex':claude?'claude':'antigravity';
        if (host && current!==host) throw Error();
        if (systemError || assistantError || codexError || row.type==='ERROR_MESSAGE') {
          host=current;
          local.errors++;
          if (systemError) {
            local.systemApiErrors++;
            // Scheduled delay only. Error events can be retries of the same request.
            if (Number.isFinite(row.retryInMs) && row.retryInMs>=0 && row.retryInMs<=Number.MAX_SAFE_INTEGER) {
              local.retryDelayEvents++;
              local.retryInMs+=row.retryInMs;
            }
          } else if (assistantError) local.assistantApiErrors++;
          else if (codexError) local.codexErrorEvents++;
          else local.antigravityErrorMessages++;
          continue;
        }
        const role=codex?p.role:claude?row.type:row.type==='USER_INPUT'?'user':'assistant';
        const value=codex?p.content:claude?row.message.content:row.content;
        const raw=Array.isArray(value)?value.map(i=>i?.type!=='tool_result' && typeof i?.text==='string'?i.text:'').join(' '):value;
        const body=typeof raw==='string'?raw.split('</USER_REQUEST>')[0].replace(/^<USER_REQUEST>/u,'').trim():'';
        const text=claude && role==='user'?claudeUserText(body):body;
        if (row.type==='USER_INPUT' && text.startsWith('<CONTEXT_SUMMARY>')) continue;
        if (!text || /^# AGENTS\.md|^<(?:skill|environment_context|subagent|turn_aborted|request_user_input)/u.test(text)) continue;
        host=current;
        if (role==='user') { local.users++; local[intent(text)]++; }
        else {
          if (p?.phase==='commentary') local.progress++;
          else local.answers++;
          if (/[?？]$/u.test(text)) {
            const hash=createHash('sha256').update(text).digest('hex');
            if (questions.has(hash)) local.repeatedQuestions++;
            questions.add(hash);
          }
        }
      }
    } finally { stream.destroy(); }
    if (!host) continue;
    local.sessions++;
    for(const name of Object.keys(local) as (keyof typeof local)[]) hosts[host][name]+=local[name];
  }
  return {hosts, hours, from:now-hours*3600000, to:now, malformed, missingTime, excludedAgents, interruptions:null, missedAlerts:null, advisory:true};
}
