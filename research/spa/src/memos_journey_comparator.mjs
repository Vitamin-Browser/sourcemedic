/** Compare fresh-backend journeys without equating random IDs or wall clocks.
 * Mutations retain order; read contracts retain payload/status but not duplicate
 * background-query counts. No normalization is applied to user note content.
 */
import assert from 'node:assert/strict';
import{isDeepStrictEqual}from'node:util';
import fs from'node:fs';
import crypto from'node:crypto';
export function canonicalMemosRequests(result,retryEvidence=[]){
 const ids=new Map(),times=new Map(),reads=new Set(),mutations=[],committedCreates=new Set();
 const id=value=>{assert.equal(typeof value,'string');assert.match(value,/^[A-Za-z0-9_-]{1,64}$/);
  if(!ids.has(value))ids.set(value,'memo#'+(ids.size+1));return ids.get(value)};
 function value(node,key=''){
  if(Array.isArray(node))return node.map(n=>value(n,key));
  if(node&&typeof node==='object')return Object.fromEntries(Object.keys(node).sort().map(k=>[k,value(node[k],k)]));
  if(typeof node!=='string')return node;
  if(key==='memoId')return id(node);
  if(['name','parent','relatedMemo'].includes(key)&&node.startsWith('memos/')){
   const uid=node.slice(6);assert.ok(ids.has(uid),'Unknown memo identity in request');return 'memos/'+ids.get(uid);
  }
  if(['createTime','updateTime'].includes(key)&&times.has(node))return times.get(node);
  if(key==='filter')for(const[uid,label]of ids)node=node.replaceAll('memos/'+uid,'memos/'+label);
  return node;
 }
 for(const request of result.apiRequests||[]){
  if(request.status===undefined&&(result.cancelledReads||[]).some(f=>new URL(f.url).pathname+new URL(f.url).search===request.path&&JSON.stringify(f.body)===JSON.stringify(request.body)))continue;
  const body=request.body?structuredClone(request.body):null;
  if(request.path==='/memos.api.MemoService/CreateMemo'){
   if(body?.memoId)id(body.memoId);
   const created=body?.memo?.createTime,updated=body?.memo?.updateTime;
   if(created){
    assert.ok(Number.isFinite(Date.parse(created)),'Invalid creation timestamp');
    assert.ok(Date.parse(created)>=result.startedAt-1000&&Date.parse(created)<=result.endedAt+1000,'Generated timestamp outside execution');
    if(updated)assert.equal(updated,created,'New memo update/create timestamp relationship changed');
    if(!times.has(created))times.set(created,'creation-time#'+(times.size+1));
   }
  }
  let pathname=request.path;
  pathname=pathname.replace(/(^\/api\/memos\/)([A-Za-z0-9_-]+)/,(_,prefix,uid)=>{
   assert.ok(ids.has(uid),'Unknown memo identity in REST path');return prefix+ids.get(uid);
  });
  const normalized={method:request.method,path:pathname,body:value(body),status:request.status};
  if(pathname==='/memos.api.MemoService/CreateMemo'){
   const committed=JSON.stringify({...normalized,status:200});
   if(request.status===409){
    assert.ok(committedCreates.has(committed),'Unmatched or changed CreateMemo conflict');
    retryEvidence.push(normalized);continue;
   }
   if(request.status===200)committedCreates.add(committed);
  }
  const method=pathname.split('/').at(-1)?.split('?')[0];
  const read=['GET','HEAD'].includes(request.method)||/^(Get|List|Search)[A-Z]/.test(method);
  if(read)reads.add(JSON.stringify(normalized));else mutations.push(normalized);
 }
 return{reads:[...reads].sort(),mutations};
}

export function compareMemosJourneys(reference,candidate){
 assert.deepEqual(reference.protocol,candidate.protocol,'Unpaired journey protocol');
 if(!reference.ok)return{status:'excluded',reason:'original_journey_failed',reference};
 if(!candidate.ok)return{status:'failed',reason:'recovered_journey_failed',reference,candidate};
 assert.equal(reference.browserVersion,candidate.browserVersion,'Unpaired browser versions');
 assert.equal(reference.backend,'real_memos_fresh_sqlite');assert.equal(candidate.backend,reference.backend);
 const originalRetries=[],recoveredRetries=[];
 const originalRequests=canonicalMemosRequests(reference,originalRetries),recoveredRequests=canonicalMemosRequests(candidate,recoveredRetries);
 const sameObservations=isDeepStrictEqual(reference.observations,candidate.observations);
 const sameApiContracts=isDeepStrictEqual(originalRequests,recoveredRequests);
 return{status:sameObservations&&sameApiContracts?'passed':'failed',sameObservations,sameApiContracts,
  comparisonPolicy:'Ordered mutations; unique read contracts; exact CreateMemo 409 retry allowed only after matching successful request; consistent generated memo IDs and bounded creation timestamps; content exact',
  idempotentCreateRetries:{reference:originalRetries,candidate:recoveredRetries},
  comparatorSha256:crypto.createHash('sha256').update(fs.readFileSync(new URL(import.meta.url))).digest('hex'),
  originalRequests,recoveredRequests,reference,candidate};
}
