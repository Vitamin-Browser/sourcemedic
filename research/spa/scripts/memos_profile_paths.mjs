import path from 'node:path';
export function memosProfilePaths(root){
 const index=process.argv.indexOf('--profile'),profile=index<0?'native-oxc':process.argv[index+1];
 if(!['native-oxc','terser-dense','terser-private-properties','obfuscated-control-flow','closure-advanced'].includes(profile))throw Error('Unknown Memos profile');
 const native=profile==='native-oxc';
 return {profile,fixture:path.join(root,native?'benchmarks/memos-training':'benchmarks/memos-variants/'+profile),
  auditRun:path.join(root,native?'runs/memos-label-audit':'runs/memos-variant-label-audit/'+profile),
  targetRun:path.join(root,native?'runs/memos-target-validation':'runs/memos-variant-target-validation/'+profile)};
}
