/** Local fixture adapter; private source, observations and maps stay out of packages. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root=path.resolve(fileURLToPath(new URL('../../../',import.meta.url)));
const directory=path.resolve(process.env.SOURCEMEDIC_FIXTURE_DIRECTORY||path.join(root,'.local/benchmark-v0'));
const host=pathToFileURL(path.join(directory,'host.mjs'));
export const {serveSite}=await import(host);
export const sites=path.join(directory,'sites');
export const graderFiles=[host];
const cases=JSON.parse(await fs.readFile(path.join(directory,'cases.json'),'utf8'));
export const fixtures=cases.map(({episode,...fixture})=>({...fixture,origin:{
  kind:'existing-vitamin-authored-synthetic',episode,
  source_record:'data_smeagol_upstream_apps/train_episodes.jsonl',original_split:'train',
  model_exposure_audit:'pending; not a blind-generalization claim',
}}));
