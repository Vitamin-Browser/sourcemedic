import assert from'node:assert/strict';
import{executedRanges,unionRanges,executedNavigationCancellation,completedIconCancellation}from'../scripts/v8_executed_ranges.mjs';
const r=(startOffset,endOffset,count)=>({startOffset,endOffset,count});
const functions=[{ranges:[r(0,100,1),r(60,70,0)]},{ranges:[r(20,40,0)]},{ranges:[r(65,69,1)]}];
assert.deepEqual(executedRanges(functions),[[0,20],[40,60],[65,69],[70,100]]);
assert.deepEqual(unionRanges([...executedRanges(functions),[20,40]]),[[0,60],[65,69],[70,100]]);
assert.deepEqual(executedRanges([{ranges:[r(0,100,0)]}]),[]);
assert.deepEqual(executedRanges([{ranges:[r(0,100,1)]},{ranges:[r(0,100,0)]}]),[],'A file containing only an uncalled function must not inherit script execution coverage');
const failure={url:'http://fixture/assets/lazy.js',method:'GET',duringNavigation:true,error:'net::ERR_ABORTED'};
const coverage={'assets/lazy.js':{sourceSha256:'expected',encoding:'v8-innermost-positive-union-v1',ranges:[[0,2]]}};
const hashes=new Map([['assets/lazy.js','expected']]);
assert.equal(executedNavigationCancellation(failure,coverage,hashes),true);
for(const patch of[{duringNavigation:false},{method:'POST'},{error:'net::ERR_FAILED'},{url:'http://other/assets/lazy.js'},{url:'http://fixture/assets/missing.js'}])
 assert.equal(executedNavigationCancellation({...failure,...patch},coverage,hashes),false);
assert.equal(executedNavigationCancellation(failure,{},hashes),false);
assert.equal(executedNavigationCancellation(failure,coverage,new Map([['assets/lazy.js','wrong']])),false);
assert.equal(executedNavigationCancellation(failure,{'assets/lazy.js':{...coverage['assets/lazy.js'],ranges:[]}},hashes),false);
const icon={...failure,url:'http://fixture/favicon.svg?v=blue',duringNavigation:false,resourceType:'other'};
const icons=new Map([['favicon.svg','a'.repeat(64)]]);
assert.equal(completedIconCancellation(icon,icons),true);
assert.equal(completedIconCancellation(icon,new Map()),false);
for(const patch of[{resourceType:'script'},{error:'net::ERR_FAILED'},{method:'POST'},{url:'http://other/favicon.svg'},{url:'http://fixture/assets/lazy.js'}])
 assert.equal(completedIconCancellation({...icon,...patch},icons),false);
console.log('PASS unused nested functions/branches excluded; executed nested ranges and repeated-script unions retained');
