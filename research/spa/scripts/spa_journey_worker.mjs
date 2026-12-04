/** Browser execution worker. Run only through the OS-isolated journey runner. */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright-core';
import{executedRanges,unionRanges,executedNavigationCancellation,completedIconCancellation}from'./v8_executed_ranges.mjs';
import{journeyExpression,stableJourneySnapshot}from'./journey_expressions.mjs';

if (process.env.SOURCEMEDIC_SPA_ISOLATED !== '1' || process.argv[1] !== '/app/scripts/spa_journey_worker.mjs') {
  throw new Error('isolated_worker_required');
}
const request = JSON.parse(fs.readFileSync(0, 'utf8'));
assert.match(fs.readFileSync('/proc/self/status','utf8'),/^CapEff:\s+0+$/m,'Worker must have no effective capabilities');
assert.equal(fs.existsSync('/home/werg'),false,'Host home must not be mounted');
assert.equal(process.env.TINKER_API_KEY,undefined,'Host credentials must not be inherited');
const startedAt=Date.now();
const backendMode=process.env.SOURCEMEDIC_SPA_BACKEND==='memos';
const protocolDecoder=backendMode?(await import('/app/protocol.mjs')).decodeRequest:null;
let backend,backendLogs='';
if(backendMode){
 fs.mkdirSync('/tmp/memos-data',{recursive:true});fs.mkdirSync('/tmp/memos-config',{recursive:true});
 backend=spawn('/backend/memos',['--addr','127.0.0.1','--port','38081','--data','/tmp/memos-data',
   '--config-dir','/tmp/memos-config','--config-apply=off','--rate-limit=false'],{stdio:['ignore','pipe','pipe']});
 for(const stream of[backend.stdout,backend.stderr])stream.on('data',chunk=>{backendLogs=(backendLogs+chunk).slice(-6000)});
 const deadline=Date.now()+20000;let ready=false;
 while(Date.now()<deadline&&backend.exitCode===null){
  try{const response=await fetch('http://127.0.0.1:38081/healthz');if(response.ok){ready=true;break}}catch{}
  await new Promise(resolve=>setTimeout(resolve,100));
 }
 if(!ready){backend.kill('SIGKILL');process.stdout.write(JSON.stringify({ok:false,error:'backend_not_ready',backendLogs}));process.exit(0)}
}
const root = '/site';
const mime = { '.js':'application/javascript', '.mjs':'application/javascript', '.html':'text/html',
  '.css':'text/css', '.json':'application/json', '.wasm':'application/wasm', '.woff2':'font/woff2',
  '.woff':'font/woff', '.svg':'image/svg+xml', '.png':'image/png','.webp':'image/webp','.webmanifest':'application/manifest+json' };
const requests = [], servedJavaScript = new Map(), servedJavaScriptHashes = new Map(), servedStaticHashes=new Map(), completedIcons=new Map(), errors = [], failures = [], observations = [];
const diagnostics=[];
const consoleMessages=[];
let navigating=false;
const server = http.createServer((incoming, response) => {
  try {
    const url = new URL(incoming.url, 'http://localhost');
    const bodyChunks=[];let bodyBytes=0;
    incoming.on('data', chunk => { bodyChunks.push(chunk);bodyBytes+=chunk.length;if(bodyBytes>1024*1024)incoming.destroy(); });
    incoming.on('end', () => {
      const bodyBuffer=Buffer.concat(bodyChunks),body=bodyBuffer.toString('utf8');
      const fixture = (request.httpFixtures || []).find(f => f.path === url.pathname && f.method === incoming.method);
      if (fixture) {
        requests.push({ method: incoming.method, path: url.pathname + url.search, body });
        response.writeHead(fixture.status || 200, { 'Content-Type':'application/json' });
        response.end(JSON.stringify(fixture.json)); return;
      }
      if(backendMode&&/^\/(?:api(?:\/|$)|memos\.api\.|file\/|healthz)/.test(url.pathname)){
        let decoded;
        try{decoded=protocolDecoder(url.pathname,bodyBuffer,String(incoming.headers['content-type']||''))}
        catch(error){errors.push('api_decode_failed: '+error.message);response.writeHead(500);response.end();return;}
        const record={method:incoming.method,path:url.pathname+url.search,body:decoded};requests.push(record);
        const upstream=http.request({hostname:'127.0.0.1',port:38081,path:incoming.url,method:incoming.method,
          headers:{...incoming.headers,host:incoming.headers.host}},answer=>{
          record.status=answer.statusCode;
          response.writeHead(answer.statusCode,answer.headers);answer.pipe(response);
        });
        upstream.on('error',()=>{response.writeHead(502);response.end('backend unavailable')});
        response.on('close',()=>upstream.destroy());
        upstream.end(bodyBuffer);return;
      }
      if (!['GET','HEAD'].includes(incoming.method)) { response.writeHead(405);response.end();return; }
      const decoded = decodeURIComponent(url.pathname);
      let filename = path.resolve(root, '.' + decoded);
      if (filename !== root && !filename.startsWith(root + '/')) { response.writeHead(403);response.end();return; }
      if (fs.existsSync(filename) && fs.statSync(filename).isDirectory()) filename = path.join(filename, 'index.html');
      if (!fs.existsSync(filename) && !path.extname(filename)) filename = path.join(root, 'index.html');
      if (!fs.existsSync(filename)) { response.writeHead(404);response.end();return; }
      const bytes = fs.readFileSync(filename);
      servedStaticHashes.set(path.relative(root,filename),crypto.createHash('sha256').update(bytes).digest('hex'));
      if (/\.(m?js)$/.test(filename)) {
        const relative=path.relative(root,filename);servedJavaScript.set(relative,bytes.length);
        servedJavaScriptHashes.set(relative,crypto.createHash('sha256').update(bytes).digest('hex'));
      }
      response.writeHead(200, { 'Content-Type':mime[path.extname(filename)] || 'application/octet-stream',
        'Cross-Origin-Opener-Policy':'same-origin', 'Cross-Origin-Embedder-Policy':'require-corp', 'Cache-Control':'no-store' });
      response.end(bytes);
    });
  } catch { response.writeHead(500);response.end(); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
let browser;
try {
  browser = await chromium.launch({ executablePath:'/browser/chrome', headless:true,
    args:['--no-sandbox','--disable-dev-shm-usage','--disable-background-networking','--disable-component-update',
      '--no-first-run','--disable-default-apps','--js-flags=--max-old-space-size=512'] });
  const context = await browser.newContext({ viewport:{width:1280,height:900}, locale:'en-US',timezoneId:'UTC',
    colorScheme:'light',reducedMotion:'reduce' });
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (['http:','https:'].includes(url.protocol) && url.origin !== 'http://127.0.0.1:'+server.address().port) return route.abort('blockedbyclient');
    return route.continue();
  });
  const page = await context.newPage();
  const pendingStatic=new Set();let staticActivity=Date.now();
  page.on('request',req=>{
    const url=new URL(req.url());
    if(url.origin==='http://127.0.0.1:'+server.address().port&&!req.isNavigationRequest()
      &&!/^\/(?:api(?:\/|$)|memos\.api\.|file\/|healthz)/.test(url.pathname)){
      pendingStatic.add(req);staticActivity=Date.now();
    }
  });
  const staticFinished=req=>{if(pendingStatic.delete(req))staticActivity=Date.now()};
  page.on('requestfinished',staticFinished);page.on('requestfailed',staticFinished);
  page.on('requestfinished',async req=>{
    const url=new URL(req.url()),relative=decodeURIComponent(url.pathname).replace(/^\//,'');
    if(url.origin==='http://127.0.0.1:'+server.address().port&&/^favicon\.(?:svg|ico|png)$/.test(relative)
      &&(await req.response())?.status()===200&&servedStaticHashes.has(relative))completedIcons.set(relative,servedStaticHashes.get(relative));
  });
  const settleStatic=async()=>{
    const deadline=Date.now()+15000;
    while(pendingStatic.size||Date.now()-staticActivity<100){
      if(Date.now()>deadline)throw Error('Static resources did not settle before navigation');
      await new Promise(resolve=>setTimeout(resolve,25));
    }
  };
  await page.coverage.startJSCoverage({resetOnNavigation:false,reportAnonymousScripts:false});
  const locator=step=>step.selector?page.locator(step.selector).nth(step.index||0):page.getByRole(step.role,{name:step.name,exact:step.exact!==false}).nth(step.index||0);
  page.setDefaultTimeout(15000);
  page.on('pageerror', error => errors.push(error.message));
  page.on('console',message=>{if(['warning','error'].includes(message.type())&&consoleMessages.length<100)consoleMessages.push({type:message.type(),text:message.text().slice(0,2000)})});
  page.on('requestfailed', req => {
    let body=null;try{const bytes=req.postDataBuffer();if(protocolDecoder&&bytes)body=protocolDecoder(new URL(req.url()).pathname,bytes,req.headers()['content-type']||'')}catch{}
    failures.push({url:req.url().replace(/http:\/\/127\.0\.0\.1:\d+/,'http://fixture'),method:req.method(),resourceType:req.resourceType(),body,
      duringNavigation:navigating,error:req.failure()?.errorText});
  });
  await page.addInitScript(() => {
    let seed=20261204;
    Math.random=()=>{seed=(Math.imul(seed,1664525)+1013904223)|0;return(seed>>>0)/4294967296};
  });
  await page.goto('http://127.0.0.1:' + server.address().port + (request.startPath || '/'), {waitUntil:'domcontentloaded'});
  const browserEnvironment=await page.evaluate(()=>({online:navigator.onLine,visible:document.visibilityState,secure:isSecureContext,locks:!!navigator.locks}));
  assert.equal(browserEnvironment.online,true,'Supplied fixture network must be online: '+JSON.stringify(browserEnvironment));
  for (const step of request.steps || []) {
    switch(step.action) {
      case 'wait_selector': await locator(step).waitFor({state:'visible'});break;
      case 'wait_expression': await page.waitForFunction(journeyExpression(step.expression,{predicate:true}));break;
      case 'click': await locator(step).click();break;
      case 'fill': await locator(step).fill(step.value);break;
      case 'goto': await settleStatic();navigating=true;try{await page.goto(new URL(step.path,page.url()).href,{waitUntil:'domcontentloaded'})}finally{navigating=false}break;
      case 'reload': await settleStatic();navigating=true;try{await page.reload({waitUntil:'domcontentloaded'})}finally{navigating=false}break;
      case 'dismiss_dialog':
        try{await page.getByRole('dialog').waitFor({state:'visible',timeout:3000});await page.keyboard.press('Escape');
          await page.getByRole('dialog').waitFor({state:'hidden',timeout:3000})}catch(error){if(!String(error.message).includes('Timeout'))throw error}break;
      case 'press': await page.keyboard.press(step.key);break;
      case 'evaluate': await page.evaluate(journeyExpression(step.expression));break;
      case 'drag':
        await page.mouse.move(step.from[0],step.from[1]);await page.mouse.down();
        await page.mouse.move(step.to[0],step.to[1],{steps:8});await page.mouse.up();break;
      case 'snapshot': {
        const read=()=>page.evaluate(journeyExpression(step.expression));let value;
        if('expected'in step){
          try{value=await stableJourneySnapshot(read,step.expected)}
          catch(error){
            if(error.message==='snapshot_not_stable'){
              assert.deepEqual(error.lastValue,step.expected,step.name);
              throw Error('snapshot_not_stable: '+step.name);
            }
            throw error;
          }
        }else value=await read();
        if (value === undefined) throw new Error('unexercised_snapshot: ' + step.name);
        if ('expected' in step) assert.deepEqual(value, step.expected, step.name);
        observations.push({name:step.name,value});break;
      }
      case 'inspect': diagnostics.push({name:step.name,value:await page.evaluate(journeyExpression(step.expression))});break;
      default: throw new Error('unknown_journey_action: ' + step.action);
    }
  }
  if (!observations.length) throw new Error('unexercised_journey');
  const screenshot = await page.screenshot();
  const drainDeadline=Date.now()+5000;
  while(requests.some(r=>r.status===undefined)&&Date.now()<drainDeadline){
    const pending=requests.filter(r=>r.status===undefined);
    if(pending.every(r=>failures.some(f=>new URL(f.url).pathname+new URL(f.url).search===r.path&&JSON.stringify(f.body)===JSON.stringify(r.body))))break;
    await new Promise(resolve=>setTimeout(resolve,25));
  }
  const cancelledReads=[],unexpectedFailures=[];
  for(const failure of failures){
    const url=new URL(failure.url),method=url.pathname.split('/').at(-1);
    const read=/^(Get|List|Search)[A-Z]/.test(method)||failure.method==='GET'&&url.pathname==='/api/sse';
    const replacement=requests.some(r=>r.path===url.pathname+url.search&&r.status===200&&JSON.stringify(r.body)===JSON.stringify(failure.body));
    if(backendMode&&failure.error==='net::ERR_ABORTED'&&read&&(failure.duringNavigation||replacement))cancelledReads.push(failure);
    else unexpectedFailures.push(failure);
  }
  const coverage={};
  for(const entry of await page.coverage.stopJSCoverage()){
    const url=new URL(entry.url);
    if(url.hostname!=='127.0.0.1')continue;
    const relative=decodeURIComponent(url.pathname).replace(/^\//,'');
    if(!/\.(?:m?js)$/.test(relative))continue;
    if(typeof entry.source!=='string')continue;
    const hash=crypto.createHash('sha256').update(entry.source).digest('hex');
    if(coverage[relative]&&coverage[relative].sourceSha256!==hash)throw Error('Coverage source changed during journey');
    const existing=coverage[relative]?.ranges||[];
    coverage[relative]={sourceSha256:hash,encoding:'v8-innermost-positive-union-v1',ranges:unionRanges([...existing,...executedRanges(entry.functions)])};
  }
  const cancelledAssets=unexpectedFailures.filter(f=>executedNavigationCancellation(f,coverage,servedJavaScriptHashes));
  const cancelledIcons=unexpectedFailures.filter(f=>completedIconCancellation(f,completedIcons));
  const remainingFailures=unexpectedFailures.filter(f=>!cancelledAssets.includes(f)&&!cancelledIcons.includes(f));
  const result = {ok:errors.length===0 && remainingFailures.length===0,startedAt,endedAt:Date.now(),observations,diagnostics,consoleMessages,errors,requestFailures:remainingFailures,cancelledReads,cancelledAssets,cancelledIcons,
    apiRequests:requests,loadedJavaScript:Object.fromEntries(servedJavaScript),coverage,backend:backendMode?'real_memos_fresh_sqlite':null,
    networkMode:'Private virtual Ethernet without a peer; loopback backend; no external link; worker capabilities dropped',
    browserEnvironment,
    browserVersion:browser.version(),
    screenshotSha256:crypto.createHash('sha256').update(screenshot).digest('hex')};
  if (JSON.stringify(result).length > 2 * 1024 * 1024) throw new Error('journey_observations_too_large');
  process.stdout.write(JSON.stringify(result));
} catch(error) {
  process.stdout.write(JSON.stringify({ok:false,error:String(error.message || error),observations,diagnostics,consoleMessages,errors,requestFailures:failures,
    apiRequests:requests,loadedJavaScript:Object.fromEntries(servedJavaScript),backendLogs,
    pageDiagnostic:browser?(await browser.contexts()[0]?.pages()[0]?.locator('body').innerText().catch(()=>''))?.slice(0,5000):null}));
} finally {
  if (browser) await browser.close();
  await new Promise(resolve=>server.close(resolve));
  if(backend){backend.kill('SIGTERM');await new Promise(resolve=>{if(backend.exitCode!==null)return resolve();backend.once('exit',resolve);setTimeout(()=>{backend.kill('SIGKILL');resolve()},2000)})}
}
