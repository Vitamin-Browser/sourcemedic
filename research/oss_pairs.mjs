/** Source-body supervision from exact first-party source-map coordinates. */
import crypto from 'node:crypto';
import {parse} from '@babel/parser';
import traverseModule from '@babel/traverse';
import {VISITOR_KEYS} from '@babel/types';
import {TraceMap,decodedMappings} from '@jridgewell/trace-mapping';
const traverse=traverseModule.default||traverseModule;
export const sha=text=>crypto.createHash('sha256').update(text).digest('hex');
const options=filename=>({sourceType:'unambiguous',allowAwaitOutsideFunction:true,
 plugins:['typescript',...(/\.[jt]sx$/.test(filename)?['jsx']:[]),'decorators-legacy','importAttributes']});
const starts=text=>{const out=[0];for(let i=0;i<text.length;i++)if(text[i]==='\n')out.push(i+1);return out};
const position=(lines,line,column)=>lines[line]===undefined?null:lines[line]+column;
function walk(node,parent,visit){
 if(!node||typeof node.type!=='string')return;
 visit(node,parent);
 for(const key of VISITOR_KEYS[node.type]||[]){const child=node[key];if(Array.isArray(child))for(const item of child)walk(item,node,visit);else walk(child,node,visit)}
}
function parseFunctions(text,filename){
 const sections=[];
 if(/\.(vue|svelte)$/.test(filename)){
  const pattern=/<script\b([^>]*)>([\s\S]*?)<\/script>/g;let match;
  while((match=pattern.exec(text)))sections.push({text:match[2],offset:match.index+match[0].indexOf('>')+1,
   filename:/lang\s*=\s*["']ts/.test(match[1])?'component.ts':'component.js'});
 }else sections.push({text,offset:0,filename});
 const result=[];
 for(const section of sections){
  let ast;try{ast=parse(section.text,options(section.filename))}catch{continue}
  walk(ast,null,(node,parent)=>{
   if(!['FunctionDeclaration','FunctionExpression','ArrowFunctionExpression'].includes(node.type))return;
   const start=node.start+section.offset,end=node.end+section.offset;
   const symbol=node.id?.name||(parent?.type==='VariableDeclarator'&&parent.id.type==='Identifier'?parent.id.name:null);
   result.push({start,end,bodyStart:node.body.start+section.offset,symbol,source:text.slice(start,end),arity:node.params.filter(p=>p.type!=='Identifier'||p.name!=='this').length,free:null,
    language:section.filename.endsWith('.tsx')?'tsx':section.filename.endsWith('.jsx')?'jsx':section.filename.endsWith('.ts')?'ts':'js'});
  });
 }
 return result;
}
const lowerBound=(array,value)=>{let l=0,r=array.length;while(l<r){const m=(l+r)>>1;if(array[m].original<value)l=m+1;else r=m}return l};
// Monotonic offsets can be assigned to their innermost lexical function in a
// single sweep. Nested callback anchors must not supervise an enclosing API.
function functionOwner(functions,startKey='start',endKey='end'){
 const sorted=[...functions].sort((a,b)=>a[startKey]-b[startKey]||b[endKey]-a[endKey]);let index=0;const stack=[];
 return offset=>{
  while(index<sorted.length&&sorted[index][startKey]<=offset){const fn=sorted[index++];
   while(stack.length&&stack.at(-1)[endKey]<=fn[startKey])stack.pop();stack.push(fn);}
  while(stack.length&&stack.at(-1)[endKey]<=offset)stack.pop();return stack.at(-1)||null;
 };
}
export function extractPairs({code,map,sourceByHash,chunk,limits={}}){
 // Remove only terminal parsed map directives, never matching inside strings.
 // All remaining source-map coordinates continue to address the same bytes.
 const terminal=code.match(/\n?\/\/[#@]\s*sourceMappingURL=[^\n]*\s*$/);
 if(terminal){try{const parsed=parse(code,{sourceType:'unambiguous'});const c=parsed.comments?.at(-1);
  if(c&&c.start>=terminal.index&&/^\s*[#@]\s*sourceMappingURL=/.test(c.value))code=code.slice(0,c.start);
 }catch{}}
 const maxContext=limits.maxContext??32000,maxTarget=limits.maxTarget??16000,minCoverage=limits.minCoverage??.5;
 const trace=new TraceMap(map),sourceData=new Map(),rejected={};const count=k=>rejected[k]=(rejected[k]||0)+1;
 for(let index=0;index<trace.sources.length;index++){
  const text=trace.sourcesContent?.[index];if(typeof text!=='string'){count('missing_embedded_source');continue}
  const candidates=sourceByHash.get(sha(text));if(!candidates?.length){count('not_pinned_first_party_source');continue}
  if(candidates.length!==1){count('ambiguous_duplicate_authored_file');continue}
  sourceData.set(index,{...candidates[0],text,lines:starts(text),segments:[],mappedLines:new Set()});
 }
 // Vendor-only assets remain in the full capture, but need no compiler AST.
 if(!sourceData.size)return {pairs:[],rejected};
 const mappings=decodedMappings(trace),generatedLines=starts(code);
 let ast;try{ast=parse(code,{sourceType:'unambiguous'})}catch{return {pairs:[],rejected:{compiled_parse:1}}}
 const functions=[],strictScopes=[];
 const programStrict=ast.program.sourceType==='module'||ast.program.directives?.some(d=>d.value.value==='use strict');
 walk(ast,null,(node,parent)=>{
  if(['ClassDeclaration','ClassExpression'].includes(node.type)||['FunctionDeclaration','FunctionExpression','ArrowFunctionExpression'].includes(node.type)&&node.body.directives?.some(d=>d.value.value==='use strict'))strictScopes.push({start:node.start,end:node.end});
  if(!['FunctionDeclaration','FunctionExpression','ArrowFunctionExpression'].includes(node.type))return;
  const carrier=parent?.type==='VariableDeclarator'?parent:node;
  functions.push({start:carrier.start,end:carrier.end,functionStart:node.start,functionEnd:node.end,bodyStart:node.body.start,arity:node.params.length,
   binding:node.id?.name||(carrier.id?.type==='Identifier'?carrier.id.name:null)});
 });
 const strictOwner=functionOwner(strictScopes);
 for(const fn of [...functions].sort((a,b)=>a.functionStart-b.functionStart))fn.strict=Boolean(programStrict||strictOwner(fn.functionStart));
 functions.sort((a,b)=>(a.end-a.start)-(b.end-b.start));
 const generatedOwner=functionOwner(functions,'functionStart','functionEnd');
 const imports=ast.program.body.filter(n=>n.type==='ImportDeclaration').map(n=>code.slice(n.start,n.end));
 const carriers=ast.program.body.flatMap(node=>node.type==='VariableDeclaration'?node.declarations.map(declaration=>({start:declaration.start,end:declaration.end,kind:'variable_declarator'})):
  [{start:node.start,end:node.end,kind:node.type}]).sort((a,b)=>a.start-b.start);
 const carrierAt=offset=>{let l=0,r=carriers.length;while(l<r){const m=(l+r)>>1;if(carriers[m].start<=offset)l=m+1;else r=m}const c=carriers[l-1];return c&&offset<c.end?c:null};
 for(let line=0;line<mappings.length;line++)for(const segment of mappings[line]){
  if(segment.length<4)continue;
  const generated=position(generatedLines,line,segment[0]);if(generated===null)continue;
  const owner=generatedOwner(generated);if(owner){owner.mappedAnchors=(owner.mappedAnchors||0)+1;
   if(generated<owner.bodyStart)owner.headerAnchorCount=(owner.headerAnchorCount||0)+1;}
  if(!sourceData.has(segment[1]))continue;
  const src=sourceData.get(segment[1]),original=position(src.lines,segment[2],segment[3]);
  if(original===null||generated===null||original>=src.text.length||generated>=code.length)continue;
  const item={original,generated,line:segment[2],generatedOwner:owner};src.segments.push(item);src.mappedLines.add(segment[2]);
  if(owner&&generated<owner.bodyStart)(owner.headerSegments||=([])).push(item);
 }
 const pairs=[];
 const compiled=(start,end)=>({asset:chunk,start,end,code:code.slice(start,end)});
 // Assign original owners for every file before examining compiled headers;
 // an optimizer can place anchors from several authored files in one chunk.
 for(const src of sourceData.values()){
  src.segments.sort((a,b)=>a.original-b.original);
  src.functions=parseFunctions(src.text,src.path);
  const originalOwner=functionOwner(src.functions);
  for(const segment of src.segments)segment.originalOwner=originalOwner(segment.original);
 }
 for(const src of sourceData.values()){
  for(const fn of src.functions){
   if(fn.source.length<100||fn.source.length>maxTarget){count('function_target_size');continue}
   // Export aliases can map back to the declaration identifier outside its
   // emitted function. Body anchors avoid treating those aliases as code.
   const segments=src.segments.slice(lowerBound(src.segments,fn.bodyStart),lowerBound(src.segments,fn.end));
   if(segments.length<4){count('insufficient_function_alignment');continue}
   const meaningfulLines=fn.source.split('\n').map((line,i)=>({line:line.trim(),number:src.text.slice(0,fn.start).split('\n').length-1+i}))
    .filter(x=>x.line&&!/^(?:\/\/|\/\*|\*|\*\/)/.test(x.line));
   const observed=new Set(segments.map(s=>s.line));const coverage=meaningfulLines.filter(x=>observed.has(x.number)).length/Math.max(1,meaningfulLines.length);
   if(coverage<minCoverage){count('low_function_line_alignment');continue}
   const direct=segments.filter(s=>s.originalOwner===fn),votes=new Map();
   for(const segment of direct)if(segment.generatedOwner)votes.set(segment.generatedOwner,(votes.get(segment.generatedOwner)||0)+1);
   const ranked=[...votes].sort((a,b)=>b[1]-a[1]||(a[0].end-a[0].start)-(b[0].end-b[0].start));
   const [carrier,anchors]=ranked[0]||[];
   if(!carrier||carrier.end-carrier.start>maxContext){count('no_bounded_complete_compiled_carrier');continue}
   if(fn.arity!==carrier.arity){count('function_interface_arity_mismatch');continue;}
   const headerMatch=(carrier.headerSegments||[]).filter(s=>s.originalOwner===fn).length/Math.max(1,carrier.headerAnchorCount||0);
   if(!carrier.headerAnchorCount||headerMatch<.8){count('function_header_owner_mismatch');continue;}
   const forward=anchors/Math.max(1,direct.length),reverse=anchors/Math.max(1,carrier.mappedAnchors||0);
   if(anchors<4||forward<.8||reverse<.65){count('ambiguous_function_scope_alignment');continue;}
   if(segments.filter(s=>s.generated>=carrier.functionStart&&s.generated<carrier.functionEnd).length/segments.length<.95){count('function_body_crosses_compiled_boundary');continue;}
   pairs.push({unitKind:'function',language:fn.language,executionMode:carrier.strict?'strict':'sloppy',
    authoredPath:src.path,authoredSha256:sha(src.text),authoredStart:fn.start,authoredEnd:fn.end,
    source:fn.source,suggestedName:fn.symbol,freeBindings:fn.free,arity:fn.arity,mappedLineFraction:coverage,
    boundaryAlignment:{directAnchorFraction:forward,reverseAnchorFraction:reverse,headerOwnerFraction:headerMatch,runtimeArityMatch:true},
    compiled:[compiled(carrier.start,carrier.end)],compiledFunctionSource:code.slice(carrier.functionStart,carrier.functionEnd),
    compiledArity:carrier.arity,moduleImports:imports,contextKind:'complete emitted function carrier; enclosing module dependencies may be outside context',
    runtimeVerified:false,rlEligible:false});
  }
  const meaningful=src.text.split('\n').map((line,i)=>({text:line.trim(),i})).filter(x=>x.text&&!/^(?:\/\/|\/\*|\*|\*\/)/.test(x.text));
  const coverage=meaningful.filter(x=>src.mappedLines.has(x.i)).length/Math.max(1,meaningful.length);
  const moduleCarriers=new Map();let uncovered=0;
  for(const segment of src.segments){const c=carrierAt(segment.generated);if(c)moduleCarriers.set(c.start,c);else uncovered++}
  const units=[...moduleCarriers.values()].sort((a,b)=>a.start-b.start);
  const contextSize=units.reduce((sum,c)=>sum+c.end-c.start,0);
  if(units.length&&contextSize<=maxContext&&uncovered===0&&src.text.length>=100&&src.text.length<=maxTarget&&coverage>=minCoverage){
   pairs.push({unitKind:'module',language:src.path.split('.').at(-1),authoredPath:src.path,authoredSha256:sha(src.text),authoredStart:0,authoredEnd:src.text.length,
    source:src.text,suggestedName:null,mappedLineFraction:coverage,compiled:units.map(c=>({...compiled(c.start,c.end),kind:c.kind})),moduleImports:imports,
    contextKind:'noncontiguous complete emitted AST carriers covering every source-map anchor for the module',runtimeVerified:false,rlEligible:false});
  }else count('module_not_bounded_or_not_sufficiently_aligned');
 }
 return {pairs,rejected};
}
