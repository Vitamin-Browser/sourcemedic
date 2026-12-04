import assert from'node:assert/strict';
import{canonicalMemosRequests,compareMemosJourneys}from'../src/memos_journey_comparator.mjs';
const create=(uid,time,content='Note')=>({method:'POST',path:'/memos.api.MemoService/CreateMemo',status:200,
 body:{memoId:uid,memo:{content,createTime:new Date(time).toISOString(),updateTime:new Date(time).toISOString()}}});
const run=(uid,time)=>({ok:true,backend:'real_memos_fresh_sqlite',browserVersion:'test',protocol:{version:1},
 startedAt:time-100,endedAt:time+100,observations:[{content:'Note'}],apiRequests:[create(uid,time),
 {method:'GET',path:'/api/memos/'+uid,body:null,status:200}]});
const a=run('original',10000),b=run('recovered',20000);
assert.equal(compareMemosJourneys(a,b).status,'passed');
b.apiRequests.push(b.apiRequests[1]);assert.equal(compareMemosJourneys(a,b).status,'passed');
b.apiRequests[0].body.memo.content='Wrong';assert.equal(compareMemosJourneys(a,b).status,'failed');
b.apiRequests[0].body.memo.content='Note';b.apiRequests[0].body.memo.updateTime=new Date(21000).toISOString();
assert.throws(()=>canonicalMemosRequests(b),/timestamp relationship/);
b.apiRequests[0].body.memo.updateTime=b.apiRequests[0].body.memo.createTime;
b.apiRequests[1]={...b.apiRequests[1],path:'/api/memos/unknown'};assert.throws(()=>canonicalMemosRequests(b),/Unknown memo identity/);
assert.equal(compareMemosJourneys({...a,ok:false},b).status,'excluded');
assert.throws(()=>compareMemosJourneys(a,{...b,protocol:{version:2}}),/Unpaired/);
const retried=run('retry',30000);
retried.apiRequests.push({...structuredClone(retried.apiRequests[0]),status:409});
assert.equal(compareMemosJourneys(a,retried).status,'passed');
assert.equal(compareMemosJourneys(a,retried).idempotentCreateRetries.candidate.length,1);
retried.apiRequests.at(-1).body.memo.content='Changed retry';
assert.throws(()=>canonicalMemosRequests(retried),/Unmatched or changed CreateMemo conflict/);
assert.throws(()=>canonicalMemosRequests({...run('only-conflict',40000),apiRequests:[{...create('only-conflict',40000),status:409}]}),/Unmatched/);
console.log('PASS generated identity/time normalization, exact content, timestamp relationships, unknown IDs, failed originals and paired protocols');
