/** Local fixture adapter for the v1 synthetic apps; sources stay in the gitignored fixtures directory. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root=path.resolve(fileURLToPath(new URL('../../../',import.meta.url)));
const directory=path.resolve(process.env.SOURCEMEDIC_FIXTURE_DIRECTORY||path.join(root,'research/benchmarks/fixtures/v1'));
const host=pathToFileURL(path.join(root,'research/benchmarks/host.mjs'));
export const {serveSite}=await import(host);
export const sites=path.join(directory,'sites');
export const graderFiles=[host];
const ids=(await fs.readdir(sites,{withFileTypes:true})).filter(e=>e.isDirectory()).map(e=>e.name).sort();
export const fixtures=await Promise.all(ids.map(async id=>({
  ...JSON.parse(await fs.readFile(path.join(directory,'apps',id,'fixture.json'),'utf8')),
  origin:{kind:'sourcemedic-authored-synthetic',wave:'v1',
    generator:'claude-haiku implementation with claude-sonnet review',
    model_exposure_audit:'pending; canary 5fb1606c-1628-41b8-971b-78a71e39a586'},
})));
