/** Independent browser journeys with no host credentials, network or filesystem access. */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
const ROOT = path.resolve(new URL('..', import.meta.url).pathname);
const digest=value=>crypto.createHash('sha256').update(value).digest('hex');
const VERIFIER_SHA=digest(fs.readFileSync(new URL(import.meta.url)));

export function runSpaJourney(captureDir, journey, { backendBinary = null, protocolDecoder = null, browserDir = null } = {}) {
  if (process.platform !== 'linux') throw new Error('spa_isolation_unavailable');
  const site=fs.realpathSync(captureDir);
  const pinnedBrowser=path.join(ROOT,'benchmarks/build-toolchain/chrome-158.0.8127.107/chrome-linux64');
  browserDir=browserDir||(fs.existsSync(pinnedBrowser)?pinnedBrowser:'/opt/google/chrome');
  const fingerprint=()=>({
    workerSha256:digest(fs.readFileSync(path.join(ROOT,'scripts/spa_journey_worker.mjs'))),
    verifierSha256:digest(fs.readFileSync(new URL(import.meta.url))),
    namespaceBootstrapSha256:digest(fs.readFileSync(path.join(ROOT,'scripts/start_spa_namespace.sh'))),
    coverageHelperSha256:digest(fs.readFileSync(path.join(ROOT,'scripts/v8_executed_ranges.mjs'))),
    expressionHelperSha256:digest(fs.readFileSync(path.join(ROOT,'scripts/journey_expressions.mjs'))),
    browserBinarySha256:digest(fs.readFileSync(path.join(browserDir,'chrome'))),
    ...(backendBinary?{backendSha256:digest(fs.readFileSync(backendBinary))}:{}),
    ...(protocolDecoder?{protocolDecoderSha256:digest(fs.readFileSync(protocolDecoder))}:{}),
  });
  const frozen=fingerprint();
  if(frozen.verifierSha256!==VERIFIER_SHA)throw Error('loaded_journey_verifier_changed_on_disk');
  const args=['--unshare-all','--unshare-user','--uid','0','--gid','0','--die-with-parent','--new-session',
    '--cap-drop','ALL','--cap-add','CAP_NET_ADMIN','--cap-add','CAP_SETUID','--cap-add','CAP_SETGID','--cap-add','CAP_SETFCAP',
    '--clearenv','--setenv','PATH','/usr/bin:/bin','--setenv','HOME','/tmp',
    '--setenv','SOURCEMEDIC_SPA_ISOLATED','1'];
  for(const name of ['/usr','/lib','/lib64','/bin']) if(fs.existsSync(name))args.push('--ro-bind',name,name);
  if(backendBinary)args.push('--ro-bind',fs.realpathSync(backendBinary),'/backend/memos','--setenv','SOURCEMEDIC_SPA_BACKEND','memos');
  if(protocolDecoder)args.push('--ro-bind',fs.realpathSync(protocolDecoder),'/app/protocol.mjs');
  args.push('--dir','/etc','--ro-bind','/etc/fonts','/etc/fonts','--dir','/app',
    '--ro-bind',path.join(ROOT,'scripts'),'/app/scripts','--ro-bind',path.join(ROOT,'node_modules'),'/app/node_modules',
    '--ro-bind',site,'/site','--ro-bind',browserDir,'/browser',
    '--dir','/run','--ro-bind',process.execPath,'/run/sourcemedic-node',
    '--proc','/proc','--dev','/dev','--tmpfs','/tmp','--chdir','/tmp','--',
    '/bin/sh','/app/scripts/start_spa_namespace.sh',
    '/usr/bin/prlimit','--cpu=120','--nofile=1024','--nproc=256','--fsize=67108864','--',
    '/run/sourcemedic-node','--max-old-space-size=512','/app/scripts/spa_journey_worker.mjs');
  const unit='sourcemedic-spa-journey-'+crypto.randomBytes(6).toString('hex');
  const command=['--user','--quiet','--pipe','--wait','--collect','--unit='+unit,
    '--property=MemoryMax=3G','--property=TasksMax=256','--property=RuntimeMaxSec=180',
    '/usr/bin/bwrap',...args];
  const input=JSON.stringify(journey);
  if(Buffer.byteLength(input)>1024*1024)throw new Error('journey_input_too_large');
  const result=spawnSync('/usr/bin/systemd-run',command,{input,encoding:'utf8',
    env:{PATH:'/usr/bin:/bin',XDG_RUNTIME_DIR:process.env.XDG_RUNTIME_DIR || '/run/user/'+process.getuid(),
      ...(process.env.DBUS_SESSION_BUS_ADDRESS?{DBUS_SESSION_BUS_ADDRESS:process.env.DBUS_SESSION_BUS_ADDRESS}:{})},
    timeout:185000,maxBuffer:4*1024*1024,killSignal:'SIGKILL'});
  if(result.error || result.status!==0) throw new Error('isolated_spa_execution_failed: '+
    (result.error?.code || result.status)+': '+String(result.stderr).slice(-600));
  let response;
  try{response=JSON.parse(result.stdout)}catch{throw new Error('invalid_spa_worker_response: '+result.stdout.slice(-200))}
  if(!isDeepStrictEqual(frozen,fingerprint()))throw Error('journey_harness_changed_during_execution');
  response.protocol={journeySha256:digest(input),...frozen};
  return response;
}

export function compareSpaJourneys(reference,candidate){
  if(!isDeepStrictEqual(reference.protocol,candidate.protocol))throw new Error('unpaired_spa_journey_protocol');
  if(reference.ok&&candidate.ok&&reference.browserVersion!==candidate.browserVersion)throw new Error('unpaired_spa_browser_version');
  if(!reference.ok)return{status:'excluded',reason:'original_journey_failed',reference};
  if(!candidate.ok)return{status:'failed',reason:'recovered_journey_failed',reference,candidate};
  const sameObservations=isDeepStrictEqual(reference.observations,candidate.observations);
  const sameApiRequests=isDeepStrictEqual(reference.apiRequests,candidate.apiRequests);
  return{status:sameObservations&&sameApiRequests?'passed':'failed',sameObservations,sameApiRequests,
    screenshotsIdentical:reference.screenshotSha256===candidate.screenshotSha256,reference,candidate};
}
