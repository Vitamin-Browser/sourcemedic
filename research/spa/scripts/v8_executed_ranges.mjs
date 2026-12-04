/** Disjoint source intervals whose innermost V8 range executed at least once. */
export function executedRanges(functions){
 const events=[],ranges=[];
 for(let fnIndex=0;fnIndex<functions.length;fnIndex++)for(let i=0;i<functions[fnIndex].ranges.length;i++){
  const fn=functions[fnIndex];
  const r=fn.ranges[i],id=ranges.length;
  if(r.startOffset>=r.endOffset)continue;
  ranges.push({start:r.startOffset,end:r.endOffset,count:r.count,span:r.endOffset-r.startOffset,fnIndex,rangeIndex:i});
  events.push({offset:r.startOffset,id,start:true},{offset:r.endOffset,id,start:false});
 }
 events.sort((a,b)=>a.offset-b.offset);
 const active=new Set(),heap=[],output=[];
 const less=(a,b)=>ranges[a].span<ranges[b].span||ranges[a].span===ranges[b].span&&
  (ranges[a].fnIndex>ranges[b].fnIndex||ranges[a].fnIndex===ranges[b].fnIndex&&ranges[a].rangeIndex>ranges[b].rangeIndex);
 const push=id=>{heap.push(id);let i=heap.length-1;while(i){const p=(i-1)>>1;if(!less(heap[i],heap[p]))break;[heap[i],heap[p]]=[heap[p],heap[i]];i=p}};
 const pop=()=>{const last=heap.pop();if(!heap.length)return;heap[0]=last;let i=0;while(true){let c=i*2+1;if(c>=heap.length)break;if(c+1<heap.length&&less(heap[c+1],heap[c]))c++;if(!less(heap[c],heap[i]))break;[heap[i],heap[c]]=[heap[c],heap[i]];i=c}};
 for(let i=0;i<events.length;){
  const offset=events[i].offset;
  while(i<events.length&&events[i].offset===offset){const e=events[i++];if(e.start){active.add(e.id);push(e.id)}else active.delete(e.id)}
  while(heap.length&&!active.has(heap[0]))pop();
  const end=events[i]?.offset;
  if(end>offset&&heap.length&&ranges[heap[0]].count>0){
   if(output.at(-1)?.[1]===offset)output.at(-1)[1]=end;else output.push([offset,end]);
  }
 }
 return output;
}
export function unionRanges(ranges){
 const output=[];
 for(const[start,end]of ranges.sort((a,b)=>a[0]-b[0]||a[1]-b[1])){
  if(output.length&&start<=output.at(-1)[1])output.at(-1)[1]=Math.max(end,output.at(-1)[1]);
  else output.push([start,end]);
 }
 return output;
}

/** A navigation cancellation is benign only when those exact script bytes ran. */
export function executedNavigationCancellation(failure,coverage,servedHashes){
 if(failure.error!=='net::ERR_ABORTED'||failure.method!=='GET'||!failure.duringNavigation)return false;
 try{
  const url=new URL(failure.url);
  if(!['fixture','127.0.0.1'].includes(url.hostname))return false;
  const relative=decodeURIComponent(url.pathname).replace(/^\//,'');
  if(!relative.startsWith('assets/')||relative.split('/').includes('..')||!/\.m?js$/.test(relative))return false;
  const executed=coverage[relative],served=servedHashes.get(relative);
  return !!served&&executed?.sourceSha256===served&&executed.encoding==='v8-innermost-positive-union-v1'&&executed.ranges.length>0;
 }catch{return false}
}

/** Chromium can cancel a favicon when a link is replaced, even without navigation.
 * Require a completed 200 load of the same captured icon elsewhere in the run.
 */
export function completedIconCancellation(failure,completedIcons){
 if(failure.error!=='net::ERR_ABORTED'||failure.method!=='GET'||!['image','other'].includes(failure.resourceType))return false;
 try{
  const url=new URL(failure.url),relative=decodeURIComponent(url.pathname).replace(/^\//,'');
  return ['fixture','127.0.0.1'].includes(url.hostname)&&/^favicon\.(?:svg|ico|png)$/.test(relative)
   &&/^[a-f0-9]{64}$/.test(completedIcons.get(relative)||'');
 }catch{return false}
}
