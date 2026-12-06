// A Linux host's first probe of its own guest: the front's key has no certificate yet. Found on the NucBox
// (2026-12-05): the lease service claimed, fetched and started a guest, then refused it with "self-signed certificate".
import test from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {X509Certificate,createHash} from 'node:crypto';
import {probeGuest} from '../network/guest-probe.mjs';
import {LINUXHOST_VM_FORMAT} from '../network/linuxhost-vm-app.mjs';

const dir=fs.mkdtempSync(path.join(os.tmpdir(),'probe-lak-'));
execFileSync('openssl',['req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256','-nodes','-subj','/CN=front','-days','1','-keyout',path.join(dir,'key'),'-out',path.join(dir,'cert')],{stdio:'ignore'});
const cert=fs.readFileSync(path.join(dir,'cert')),key=fs.readFileSync(path.join(dir,'key'));
const spki=new X509Certificate(cert).publicKey.export({format:'der',type:'spki'});
const deploymentId='0x'+'17'.repeat(32),expected={appSha256:'ab'.repeat(32),runtimeId:'cd'.repeat(32)};

async function front(){
  const server=https.createServer({key,cert},(req,res)=>{
    const u=new URL(req.url,'https://x');
    if(u.pathname==='/.well-known/enclave-ready'){res.end('ready');return;}
    res.end(JSON.stringify({format:LINUXHOST_VM_FORMAT,nonce:u.searchParams.get('nonce'),transportKey:spki.toString('base64'),appSha256:expected.appSha256}));
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const port=server.address().port;
  return {server,open:()=>new Promise((res,rej)=>{const s=net.connect(port,'127.0.0.1',()=>res(s));s.once('error',rej);})};
}

test('the first probe of a guest whose key has no certificate takes the key from the report, not from the certificate',async t=>{
  const {server,open}=await front();t.after(()=>server.close());
  const seen=[],verifyLinuxHostVm=async(doc,key,nonce,o)=>{seen.push({key,nonce:nonce.toString('hex'),deploymentId:o.deploymentId});return {ok:true};};
  const common={deploymentId,hostname:'a1717.invalid',expected,openApp:open,linuxHostVm:{policy:{},hostSession:{}},verifyLinuxHostVm};
  // as every other local probe: a certificate nobody issued is refused
  await assert.rejects(probeGuest(common),/self[- ]signed/i);
  assert.equal(seen.length,0,'no report is judged over a connection that was refused');
  const r=await probeGuest({...common,localAttestedKey:true});
  assert.equal(r.verified,true);assert.equal(r.ready,true);
  assert.equal(r.spkiSha256,createHash('sha256').update(spki).digest('hex'));
  assert.ok(seen.length===1&&seen[0].key.equals(spki)&&seen[0].deploymentId===deploymentId,'the report is judged against the key this connection presented');
});

test('a report that does not verify still admits nothing',async t=>{
  const {server,open}=await front();t.after(()=>server.close());
  await assert.rejects(probeGuest({deploymentId,hostname:'a1717.invalid',expected,openApp:open,localAttestedKey:true,linuxHostVm:{policy:{},hostSession:{}},
    verifyLinuxHostVm:async()=>({ok:false,reason:'not this boot\'s key'})}),/whole-VM guest proof refused: not this boot's key/);
});

test('the relaxed transport is the Linux host\'s loopback probe and nothing else',async()=>{
  const open=async()=>{throw new Error('never opened');};
  for(const o of [{openApp:open},{openApp:open,linuxHostVm:{},pinnedSpkiSha256:'ab'.repeat(32)},{openApp:open,linuxHostVm:{},startupEgress:true},{direct:true,address:'127.0.0.1',linuxHostVm:{}},{proxy:'127.0.0.1:1',linuxHostVm:{}}])
    await assert.rejects(probeGuest({deploymentId,hostname:'x.invalid',expected,localAttestedKey:true,...o}),/own first probe|exactly one|startup egress/);
});
