import path from 'node:path';
import { acquireLockDir, atomicWriteWithFsync, releaseLockDir } from './fs-lock.ts';
import { check, digest, fileName, fileText, maxDocs, object, parse, plainPath, planIdentity, privateRoot, responseText, tencentText, type Source } from './document-transport.ts';

type Request = (url:string, method:string, extra?:Record<string,string>, body?:string) => Promise<Response>;
const receiptPath = (kind:string, value:unknown) => plainPath(path.join(privateRoot(),'document-sync',`${kind}-${digest(JSON.stringify(value))}.json`));

/** The vendor version allows stale edits. Only initialize a newly created blank document once. */
export async function createTencent(source:Source, headers:Record<string,string>, name:string, text:string, request:Request) {
  const file = receiptPath('doc',[source.id,source.folderId,headers['Client-Id'],headers['Open-Id'],name,digest(text)]);
  const lock = acquireLockDir(file+'.lock',{retries:0});
  const api = 'https://docs.qq.com/openapi';
  const save = (phase:string, id?:string) => atomicWriteWithFsync(file,JSON.stringify({phase,id}));
  try {
    const raw = fileText(file);
    const prior = raw ? parse(raw) : undefined;
    let id:unknown;
    if (prior !== undefined) {
      check(object(prior) && prior.phase !== 'creating', 'check_remote_creation_before_retry');
      id = prior.id;
    } else {
      // Persist intent before the non-idempotent POST, including on response loss.
      save('creating');
      const title = Array.from(name.replace(/\.md$/iu,'')).slice(0,36).join('');
      const response = await request(`${api}/drive/v2/files`,'POST',{'Content-Type':'application/x-www-form-urlencoded'},
        new URLSearchParams({title,type:'doc',folderID:source.folderId!}).toString());
      const created = parse(await responseText(response));
      check(response.ok && object(created) && created.ret === 0 && object(created.data),'document_creation_unconfirmed');
      id = created.data.ID;
    }
    check(typeof id === 'string' && /^[\w$-]{1,180}$/u.test(id),'invalid_created_document');
    if (!prior) save('created',id);
    const doc = `${api}/doc/v3/${encodeURIComponent(id)}`;
    const access = await request(`${api}/drive/v2/files/${encodeURIComponent(id)}/access`,'GET');
    const rights = parse(await responseText(access));
    check(access.ok && object(rights) && rights.ret === 0 && object(rights.data) && rights.data.isOwner === true
      && rights.data.readEnable === true && rights.data.editEnable === true,'creator_access_required');
    const get = async () => {
      const response = await request(doc,'GET');
      check(response.status === 200 && !response.headers.has('content-range'),'document_unavailable');
      const data = parse(await responseText(response));
      const current = tencentText(data);
      return { ...current, data };
    };
    let current = await get();
    const body = text.replace(/\r\n/gu,'\n').trim();
    if (!prior) {
      const data = current.data;
      check(!current.text && object(data) && object(data.document) && data.document.type === 'Document','new_document_not_blank');
      let node = data.document;
      for (const type of ['MainStory','Section','Paragraph']) {
        if (node.type === 'Paragraph') break;
        check(Array.isArray(node.children) && node.children.length === 1 && object(node.children[0]),'new_document_not_blank');
        node = node.children[0];
        check(node.type === type || node.type === 'Paragraph','new_document_not_blank');
      }
      check(node.type === 'Paragraph' && node.begin === 0 && Array.isArray(node.children) && !node.children.length,'new_document_not_blank');
      save('inserting',id);
      const result = await request(`${doc}:batchUpdate`,'POST',{'Content-Type':'application/json'},JSON.stringify({ version:Number(current.version),
        requests:[{insertText:{text:body,location:{index:node.begin}}}] }));
      check(result.ok,'document_update_unconfirmed');
      current = await get();
    }
    // A repeated request may verify the original write but may never insert a second time.
    check(current.text === body, 'document_readback_failed_check_remote');
    save('verified',id);
    return {status:'verified',document:id,version:current.version};
  } finally { releaseLockDir(lock); }
}

// Only DAV multistatus data is accepted. No DTD, entity declarations or external URL resolution.
function davResult(xml:string, collection:URL, changes:boolean, files:Set<string>) {
  check(!/<!/u.test(xml) && /xmlns(?::[\w.-]+)?=["']DAV:["']/u.test(xml),'invalid_dav_xml');
  const body=xml.replace(/^\s*<\?xml[^?]*\?>/u,'').replace(/<(\/?)\w+:/gu,'<$1').trim();
  check(/^<multistatus(?:\s[^>]*)?>[\s\S]*<\/multistatus>$/u.test(body),'incomplete_dav_response');
  const names = new Set<string>();
  let count=0;
  const tail=body.replace(/^<multistatus[^>]*>|<\/multistatus>$/gu,'').replace(/<response(?:\s[^>]*)?>([\s\S]*?)<\/response>/gu,(_, block:string)=>{
    const hrefs=[...block.matchAll(/<href>([^<]+)<\/href>/gu)];
    const statuses=[...block.matchAll(/<status>HTTP\/\d(?:\.\d)?\s+(\d{3})[^<]*<\/status>/gu)].map(m=>Number(m[1]));
    check(++count<=4000 && hrefs.length===1 && statuses.length && !block.includes('<response') &&
      (statuses.every(n=>n===200) || (changes && statuses.length===1 && statuses[0]===404 && !block.includes('<propstat'))),'invalid_dav_item');
    const raw=hrefs[0][1].replaceAll('&amp;','&');
    check(!/(?:^|\/)\.{1,2}(?:\/|$)|%2f|%5c|%2e|[\\?#]/iu.test(raw),'unsafe_dav_href');
    const location=new URL(raw,collection);
    check(location.origin===collection.origin && !location.username && !location.password && location.pathname.startsWith(collection.pathname),'unsafe_dav_href');
    const name=decodeURIComponent(location.pathname.slice(collection.pathname.length));
    if (!name || name.endsWith('/')) return '';
    check(!name.includes('/') && !names.has(name),'ambiguous_dav_href');
    names.add(name);
    if (/\.md$/iu.test(name)) {
      if (statuses[0]===404) files.delete(fileName(name));
      else files.add(fileName(name));
    }
    return '';
  }).trim();
  check(files.size<=maxDocs,'source_budget_exceeded');
  if (!changes) { check(!tail,'incomplete_dav_response');return; }
  const token=/^<sync-token>([^<>&\s]{1,2048})<\/sync-token>$/u.exec(tail)?.[1];
  check(token,'invalid_dav_token');
  return token;
}

/** Read-only discovery, restricted to the exact configured collection and depth one. */
export async function discoverDav(source:Source, request:Request) {
  const collection=new URL(source.endpoint!.replace(/\/+$/u,'')+'/');
  const changes=source.discovery==='sync-collection';
  const file=receiptPath('dav',planIdentity(source));
  const raw=changes && fileText(file);
  const saved=raw ? parse(raw) : {token:'',files:[]};
  check(object(saved) && typeof saved.token==='string' && /^[^<>&\s]{0,2048}$/u.test(saved.token) && Array.isArray(saved.files) &&
    saved.files.length<=maxDocs && saved.files.every(n=>typeof n==='string' && !n.includes('/') && /\.md$/iu.test(fileName(n))),'invalid_dav_cursor');
  const body=changes ? `<D:sync-collection xmlns:D="DAV:"><D:sync-token>${saved.token}</D:sync-token><D:sync-level>1</D:sync-level><D:prop><D:getetag/></D:prop></D:sync-collection>` :
    '<D:propfind xmlns:D="DAV:"><D:prop><D:resourcetype/></D:prop></D:propfind>';
  const response=await request(collection.href,changes?'REPORT':'PROPFIND',{'Content-Type':'application/xml; charset=utf-8',Depth:changes?'0':'1'},body);
  check(response.status===207 && !response.headers.has('content-range') && !response.headers.has('link'),'incomplete_dav_response');
  const files=new Set<string>(saved.files);
  const token=davResult(await responseText(response),collection,changes,files);
  const names=[...files].sort();
  if (changes) {
    const lock=acquireLockDir(file+'.lock',{retries:0});
    try {
      check(fileText(file)===raw,'dav_cursor_changed');
      atomicWriteWithFsync(file,JSON.stringify({token,files:names}));
    } finally { releaseLockDir(lock); }
  }
  return names;
}
