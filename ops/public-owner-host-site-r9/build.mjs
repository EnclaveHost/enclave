// Additive site release r9: the exact live tree (r8, bafybeidipe…wray) plus the dashboard graph rebuilt from the r8
// source with the backport of main f8f996a1a (backport.py: the public host list shows an owner-only Shield host to
// every reader, as a status row; pricing.js changes again and fleet-list.js changes). Same esbuild options and layout
// as r4's to r8's build.mjs, so every chunk the change does not reach comes out byte-identical to the one already
// served. Only js/boot.js is replaced. No network, no activation.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {build, stop} from '/home/steven/Documents/Codex/2026-10-18/wo/work/enclave/node_modules/esbuild/lib/main.js';
import {loadSiteRelease} from '../production-composite-release-r1/build-composite.mjs';
const p=path.dirname(new URL(import.meta.url).pathname);
const sha=b=>createHash('sha256').update(b).digest('hex');
const R4_SOURCE='/home/steven/Documents/Codex/2026-10-18/wo/work/rpc-production-final-20261025/source/ops/unified-funding-20261028/wallet-release-reader-site-r4/source/enclave';
const CHANGED={'site/components/deployments/deployments.js':'9f31970627016b7de30d1065e100992ffc03e8e26dff423c43663fe74b4ca6f8',
  'network/network-policy-core.mjs':'27983befffb6c78b5433678dce55c771fb4c32b7efe8bbd32bea60c2add6ce14',
  'site/js/core/enclave-network.js':'ce2de79a8b1a1e122a6d2d01618f588f9829d4c5aa0a07d1d52a0d341f8e54f0',
  'site/js/core/pricing.js':'19829f94b105188ed9692bb25adaa1151605b3717fbd579b6b15c17d921a3a9a',
  'site/components/fleet-list/fleet-list.js':'1d3cdf7f7e5c2dd28ee32b1ca14a97e2482dd32a31cfa4c02100d8777b67c516',
  'site/js/core/protection.js':'be431eac3bc994fb0ed9f6c5dfee86699df5706f09e447a0bbf125a4ce383b99',
  'site/js/core/verify.js':'934af0eb7d4455f7a160161994483cf3c1674cd7bac71e2eece4a4b7ea36b45b'};
const BASE_CID='bafybeidipefp3bk3ej6wuz5patd53yjeurwitfvzkggg2dc4dycj44wray';
const base='/home/steven/Documents/Codex/2026-10-18/wo/work/rpc-production-final-20261025/unified-funding-20261028/linux-shield-host-site-r8/composite/site';
const before=JSON.parse(fs.readFileSync(p+'/base-files.json'));
function inventory(root){let out={};function walk(d){for(const e of fs.readdirSync(d,{withFileTypes:true})){const a=path.join(d,e.name);if(e.isSymbolicLink())throw Error('symlink');if(e.isDirectory())walk(a);else if(e.isFile())out[path.relative(root,a)]=sha(fs.readFileSync(a));else throw Error('special file');}}walk(root);return out;}
function equal(a,b){return Object.keys(a).length===Object.keys(b).length&&Object.entries(a).every(([k,v])=>b[k]===v);}
// the source is the tracked r4 snapshot except the pinned change
const src=inventory(p+'/source/enclave'),ref=inventory(R4_SOURCE);
if(Object.keys(src).length!==Object.keys(ref).length)throw Error('source file set differs from r4');
for(const [n,h] of Object.entries(src)){if(!(n in ref))throw Error('source file not in r4 '+n);if(n in CHANGED){if(h!==CHANGED[n]||ref[n]===h)throw Error('changed source pin '+n);}else if(ref[n]!==h)throw Error('source drift '+n);}
if(!equal(inventory(base),before))throw Error('base changed');
if(fs.existsSync(p+'/build')||fs.existsSync(p+'/composite'))throw Error('new output required');
const site=p+'/source/enclave/site';
const r=await build({entryPoints:[site+'/js/boot.js'],bundle:true,splitting:true,format:'esm',target:['es2022'],minify:true,sourcemap:true,outdir:p+'/build',outbase:site,entryNames:'[dir]/[name]-public-owner-host-r9',chunkNames:'js/chunks/[name]-[hash]',external:['https://*','/vendor/*'],nodePaths:['/home/steven/Documents/Codex/2026-10-18/wo/work/enclave/node_modules'],metafile:true,logLevel:'error'});
if(!Object.keys(r.metafile.inputs).some(n=>n.endsWith('wallet-release-controller.js')))throw Error('migration controller disconnected');
fs.writeFileSync(p+'/build/js/boot.js','export { navigate } from "./boot-public-owner-host-r9.js";\nimport "./deployment-search-clear-54a35db6e1f0.js";\n');
fs.writeFileSync(p+'/metafile.json',JSON.stringify(r.metafile,null,2)+'\n');
await stop(); // Release the esbuild service before importing the full content-addressed tree.
fs.cpSync(site+'/wallet-release',p+'/build/wallet-release',{recursive:true});
const output=inventory(p+'/build');
const delta=Object.fromEntries(Object.entries(output).filter(([n,h])=>!(n in before)||n==='js/boot.js'||before[n]!==h));
for(const n of Object.keys(delta))if(n in before&&n!=='js/boot.js'&&delta[n]!==before[n])throw Error('unexpected replacement '+n);
fs.mkdirSync(p+'/composite');fs.cpSync(base,p+'/composite/site',{recursive:true});
fs.cpSync(p+'/build',p+'/composite/site',{recursive:true});
const after=inventory(p+'/composite/site');
for(const [n,h]of Object.entries(before))if(n!=='js/boot.js'&&after[n]!==h)throw Error('preservation '+n);
const lib=await loadSiteRelease('/home/steven/Documents/Codex/2026-10-18/wo/work/enclave/scripts/site-release');
let imp=lib.importDirectory(p+'/composite/site');
const cid=imp.cid,rows=JSON.stringify(imp.files),car=lib.writeCar(p+'/composite/site.car',cid,imp.blocks);
fs.writeFileSync(p+'/composite/site-root.block',imp.root);imp=null;
const rt=lib.readCar(fs.readFileSync(p+'/composite/site.car'),{expectRoot:cid});
if(JSON.stringify(rt.files)!==rows)throw Error('CAR roundtrip');
if(!equal(inventory(base),before))throw Error('base changed after build');
const result={schema:'enclave-wallet-release-site/1',status:'BUILT_NOT_ACTIVATED',baseCid:BASE_CID,cid,files:after,delta,changedExisting:['js/boot.js'],preservedExisting:Object.keys(before).length-1,car,changedSource:CHANGED,sourceBase:'ops/unified-funding-20261028/wallet-release-reader-site-r4/source/enclave',statement:'Exact live base (r8) plus the r4 reconstructed graph rebuilt with seven source files changed from r4: the six of r6 to r8, and the host list component, which with the inventory rule now shows a fresh owner-only Enclave Shield host (Windows or Linux) to every reader as a status row with its count of hosted deployments and the note that it takes no general deployments. Only the boot entry is replaced; all other files retained. No contract, grant, wallet, payment or lifecycle change. Display only: marketplace eligibility, pricing and placement are untouched, and the relay still decides what a host serves.'};
fs.writeFileSync(p+'/release.json',JSON.stringify(result,null,2)+'\n');
console.log(JSON.stringify({cid,files:Object.keys(after).length,preserved:result.preservedExisting,delta:Object.keys(delta).length,car}));
