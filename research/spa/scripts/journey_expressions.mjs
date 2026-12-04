/** Browser-side fixture expressions may be values, promises, or zero-arg functions. */
export function journeyExpression(expression,{predicate=false}={}){
 if(typeof expression!=='string'||!expression.trim())throw Error('Missing journey expression');
 return `(async()=>{const evaluated=(${expression});const value=await(typeof evaluated==='function'?evaluated():evaluated);${predicate?"if(typeof value!=='boolean')throw new Error('Journey predicate must resolve to a boolean');":''}return value})()`;
}
import{isDeepStrictEqual}from'node:util';

/** Record an expected value only after it stays observable across a settle window. */
export async function stableJourneySnapshot(read,expected,{timeoutMs=15000,stableMs=100,intervalMs=25,
 now=()=>Date.now(),sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms))}={}){
 const deadline=now()+timeoutMs;let matchedAt=null,lastValue;
 while(true){
  lastValue=await read();const time=now();
  if(lastValue!==undefined&&isDeepStrictEqual(lastValue,expected)){
   if(matchedAt===null)matchedAt=time;
   if(time-matchedAt>=stableMs)return lastValue;
  }else matchedAt=null;
  if(time>=deadline){const error=new Error('snapshot_not_stable');error.lastValue=lastValue;throw error;}
  await sleep(intervalMs);
 }
}
