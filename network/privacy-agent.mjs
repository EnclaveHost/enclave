#!/usr/bin/env node
// The host's privacy agent: every app this host serves reaches the internet, and is reached, only through the Enclave
// network (docs/design/enclave-network.md) - two WireGuard circuits through qualified providers, the owner's bring-your-own
// WireGuard peer, or (on a host that opted in) direct hosting on its own qualified public address, as the owner's signed
// v5 network policy says. TUNA (NKN) is retired: a configuration without enclaveNetwork is refused, and the retired TUNA
// settings an older configuration may still carry are ignored.
import {startingShieldTransport} from './shield-starting-transport.mjs';
import fs from 'node:fs/promises';
import fs_sync from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {privateKeyToAccount} from 'viem/accounts';
import {keccak256,toBytes} from 'viem';
import {LeaseReader,AdmissionGate} from './lease-reader.mjs';
import {WalletAllowFile,withWalletAdmission} from './wallet-admission.mjs';
import {EnclaveNetworkManager} from './wg-manager.mjs';
import {createNetworkHost} from './enclave-network-host.mjs';
import {WgControlTransport} from './wg-control.mjs';
import {HostServiceTransport,validateHostServicesTransport,hostServiceLifecycle} from './host-service-transport.mjs';
import {createHostServiceGate} from './host-service-gate.mjs';
import {hostServicesPolicyConfig,hostServicesGateAuthority} from './host-policy-gate-config.mjs';
import {hostPolicyCarrierGate} from './host-policy-carrier-gate.mjs';
import {createPaidNetwork} from './paid-network.mjs';
import {ShieldHostProof} from './shield-host-proof.mjs';
import {LinuxHostProof} from './linuxhost-host-proof.mjs';
import {parseToolOutput} from '../linux/host/linuxhost-evidence.mjs';
import {execFile} from 'node:child_process';
import {RoutePublisher} from './route-publisher.mjs';
import {EgressMap} from './egress-map.mjs';
import {LocalAppRouter} from './local-app-router.mjs';
import {networkUse} from './network-policy.mjs';
// how long a lease still running on chain is believed from its last agreeing read when a chain read fails outright
const LEASE_GRACE_MS=10*60_000;
// how long one round waits for the chain before it goes on with the held leases (a slow read through a failing control
// circuit must not hold up the round past the 60-s proofs: 2026-10-16 01:41:42Z every k11-4 app lapsed at once)
// 45 s, not 20: reads through the control circuits (two WireGuard hops, several calls) often took longer, so every other
// round logged a failure while the read finished in the background and refreshed the leases anyway (k11-4, 2026-10-18:
// 554 "no chain answer within 20 s" from 11:04Z, no lapse). A lease is good for 90 s from its block (lease-reader.mjs),
// and the guest proofs renew on their own (refreshProofs), so a longer wait holds nothing else up.
export const CHAIN_DEADLINE_MS=45_000;
import {DurableState} from './durable-state.mjs';
import {localAppForwarder} from './local-app-transport.mjs';
import {pvmAppPort,openPvmApp,pvmForwarder} from './pvm-app-transport.mjs';
import {probeGuest} from './guest-probe.mjs';
import {probeNativeGuest,nativeStartupForwarder} from './native-startup-overlay.mjs';
import {createProbeScheduler} from './probe-scheduler.mjs';
import {GuestdIngress} from './guestd-ingress.mjs';
import {SnpVmIngress,validSnpVmExpectation,seedSnpVmCertChain} from './snp-vm-app.mjs';
import {ShieldIngress} from './shield-ingress.mjs';
import {guardedFetch} from './guarded-fetch.mjs';
import {delegatedIPNS} from './discovery-http.mjs';
import {validateAppNames} from './app-ingress.mjs';
import {DirectoryClient} from './directory-client.mjs';
import {createProviderBootstrap,providerRegistryReader,createNetworkFetch} from './provider-bootstrap.mjs';

// Settings of the retired TUNA transport (and of the TUNA-era direct hosting it carried) that an older configuration may
// still hold. They are ignored, never acted on: no NKN wallet, provider inventory, control guard or currency conversion runs.
export const RETIRED_SETTINGS=['nknRpc','inventory','control','runtime','defaults','tunaUSDC','currencyManagement','connectivity','direct'];
// A stop (SIGTERM/SIGINT) that arrived while the daemon was still starting, thrown only once everything it owns has been
// released: the stop the operator asked for, not a startup failure, so the command line exits 0 for it (runPrivacyCli)
export class StartupCancelled extends Error{constructor(){super('privacy agent stopped during startup');this.name='StartupCancelled';this.code='ENCLAVE_STARTUP_CANCELLED';}}
// Owned resources that could not be released: never reported as a clean stop (runPrivacy, runPrivacyCli)
// (one failure seen by two releases - the stop's and the startup's unwinding - is one failure)
const cleanupFailed=(what,all)=>{const failed=[...new Set(all)];
  return new AggregateError(failed,`${what} failed: ${failed.map(e=>e?.message??String(e)).join('; ')}`);};
export const NETWORK_REQUIRED='enclaveNetwork configuration required: TUNA is retired, and apps are served only on the Enclave network (docs/design/enclave-network.md)';

// Timely admission is independent of slow allocation and publication work. Even
// a hung RPC, allocator or distributor cannot extend an old authorization.
// How a circuit's route is probed. A guarded circuit: through its guard's SOCKS, which reaches only the exit's 80 and 443.
// A direct route, or a one-hop circuit (there is no guard to go through): from this host's own address to the route's
// address, with the app's name in the TLS hello and its attested key pinned (probeGuest refuses a direct probe without).
export function routeProbeTransport(circuit,startupEgress=false){
  const own=circuit.transport==='direct'||(circuit.kind==='network'&&!circuit.providers?.guard);
  return {address:circuit.address,direct:own,proxy:own?undefined:circuit.isolation.guardAddress,domainIndependent:!own&&startupEgress===true};
}

export class PrivacyAgent {
  // wallet (wallet-admission.mjs WalletAllowFile, enclaveNetwork.walletAdmission): the node's host-wallet allows, a third
  // admission factor; null admits on the lease and guest proof alone, as before
  constructor({apps,runner,account,leaseReader,probe,distribute,directory,dns,network,qualification,paid=null,wallet=null,chainDeadlineMs=CHAIN_DEADLINE_MS,now=Date.now,log=()=>{}}){
    if(!network)throw new Error(NETWORK_REQUIRED);
    Object.assign(this,{apps,leaseReader,probe,distribute,directory,now,log,network,chainDeadlineMs});this.refreshing=false;this.closed=false;this.publishing=false;this.configured=[];this.proving=new Map();this.proofFailures=new Map();this.chainRead=null;
    this.admission=withWalletAdmission(new AdmissionGate({runner,expected:id=>this.apps.find(a=>a.deploymentId===id)?.expected,now}),wallet);
    this.manager=new EnclaveNetworkManager({runtime:network.runtime,admission:this.admission,providers:network.providers,byoConfig:network.byoConfig,probeEgress:network.probeEgress,direct:network.direct,hostEgress:network.hostEgress||null,distance:network.distance||null,oneHop:network.oneHop||null,paid,now,log,
      probe:(app,circuit)=>probe(app.deploymentId,app.expected,circuit),publish:(id,routes)=>this.publisher.publish(id,routes)});
    this.publisher=new RoutePublisher({directory:path.join(directory,'routes'),account,lease:id=>leaseReader.get(id),
      policy:id=>this.manager.apps.get(id)?.policy,qualification,now,distribute:async(id,value)=>{
        if(distribute)await distribute(id,value).catch(e=>log('optional route mirror: '+e.message));
      }});
    // apps this host serves reach each other here, not out through one's egress and back through the other's circuits
    this.router=network.localRoutes===false||!network.runtime?.forward?null:new LocalAppRouter({log,forward:(stream,id)=>network.runtime.forward(stream,id),
      target:name=>{for(const app of this.manager.apps.values()){
        if(!app.names?.some(n=>n.toLowerCase()===name))continue;
        // only a website the owner serves publicly, to an app whose lease and guest proof are current
        if(app.isPublic===false||networkUse(app.policy).ingress==='none'||!this.admission.allows(app.id))return null;
        return app.id;
      }return null;}});
    this.egress=new EgressMap({directory,manager:this.manager,dns,router:this.router,now,log});this.status=new DurableState(directory);
  }
  async refreshAuthorization(){
    if(this.refreshing||this.closed)return;this.refreshing=true;this.authorizationRefresh={phase:"chain",startedAt:this.now()};void this.snapshot().catch(e=>this.log(e.message));
    try{
      // A chain read that fails outright (the control circuits or this host's uplink down for a minute) must not lapse
      // every app: leases still running on chain are held up to LEASE_GRACE_MS after their last agreeing read, and the
      // round goes on to the policies and guest proofs (2026-10-13 15:21Z: control circuits down ~1 min -> three apps'
      // egress OFF, their leases fine).
      let leases;
      // an app-less host (host services only) has no lease to read: no chain round every 15 s for nothing
      if(!this.apps.length)leases=[];
      else try{
        // one read at a time: a read still running from an earlier round is not doubled, and that round's leases are held
        if(this.chainRead)throw new Error('the previous chain read has not finished');
        const began=this.now();
        const read=this.chainRead=this.leaseReader.refresh(this.apps.map(a=>a.deploymentId)).finally(()=>{if(this.chainRead===read)this.chainRead=null;
          // a read that answered after the deadline still refreshed the leases: say how long it took (once a minute at most)
          const took=this.now()-began;if(took>this.chainDeadlineMs&&this.now()-(this.lateChainSaid||0)>60_000){this.lateChainSaid=this.now();this.log(`chain read answered after ${Math.round(took/1000)} s (past the ${this.chainDeadlineMs/1000}-s deadline; its leases count)`);}});
        let timer;
        leases=await Promise.race([read,new Promise((_,j)=>{timer=setTimeout(()=>j(new Error(`no chain answer within ${this.chainDeadlineMs/1000} s`)),this.chainDeadlineMs);})]).finally(()=>clearTimeout(timer));
      }
      catch(e){
        const held=this.leaseReader.hold?this.leaseReader.hold(LEASE_GRACE_MS):[];
        this.log(`chain authorization read failed: ${e.message}; ${held.length} running lease(s) held from their last agreeing read`);
        leases=held.map(id=>this.leaseReader.get(id)).filter(Boolean);
      }
      for(const lease of leases)this.admission.observeLease(lease);
      this.authorizationRefresh.phase="policy";void this.snapshot().catch(e=>this.log(e.message));
      const policies=await Promise.allSettled(this.apps.map(async app=>{const lease=this.leaseReader.get(app.deploymentId);
        if(!this.network.onNetwork(app.deploymentId))throw new Error('not on the Enclave network (enclaveNetwork.apps), and TUNA is retired');
        return {...app,isPublic:!!lease?.isPublic,policy:await this.network.policyFor(app,lease)};}));
      const configured=[];policies.forEach((r,i)=>{if(r.status==='fulfilled')configured.push(r.value);else{this.admission.revoke(this.apps[i].deploymentId);this.log(`app policy ${this.apps[i].deploymentId.slice(0,10)}: ${r.reason.message}`);}});
      await this.manager.configure(configured);
      this.configured=configured;
      // guest proofs renew on their own (refreshProofs), so neither a slow app nor a slow round holds up the others
      void this.refreshProofs();
    }catch(e){this.authorizationRefresh.error=e.message;this.log('chain/app authorization: '+e.message);}finally{this.authorizationRefresh.completedAt=this.now();this.authorizationRefresh.phase='idle';this.refreshing=false;this.manager.enforceAdmission();}
  }
  // A proof lasts 60 s and is renewed once 40 s or less remain, every 5 s (a Shield guest makes one report at a time).
  // Each app's renewal runs on its own: one app's slow or hanging probe, or a slow chain round, never delays another
  // app's proof (2026-10-16 01:41:42Z: one round waited on its slowest step and all eight k11-4 apps lapsed together).
  // -> settles when every renewal in flight has.
  refreshProofs(){
    if(this.closed)return Promise.resolve();
    for(const app of this.configured){
      const id=app.deploymentId;
      // the lease and proof alone: an app whose wallet allow is withheld keeps its proof current, and is not asked every 5 s
      if(this.proving.has(id)||(this.admission.proven(id)&&this.admission.proofs.get(id).validUntil-this.now()>40000))continue;
      // after a failure the app waits 4 s before it is asked again, and the same failure is logged once a minute (a guest
      // that is still starting answers the same thing for many minutes)
      const failure=this.proofFailures.get(id);
      if(failure&&this.now()-failure.at<4000)continue;
      const run=this.admission.attest(id,(i,expected)=>this.probe(i,expected,null))
        .then(()=>{this.proofFailures.delete(id);})
        .catch(e=>{const kept=this.admission.failed(id,e),line=`${e.message}${kept?' (last proof kept until it expires)':''}`,last=this.proofFailures.get(id);
          const repeat=last&&last.line===line&&this.now()-last.loggedAt<60000;
          this.proofFailures.set(id,{at:this.now(),line,loggedAt:repeat?last.loggedAt:this.now(),count:repeat?last.count+1:1});
          if(!repeat)this.log(`local guest proof ${id.slice(0,10)}: ${line}${last?.line===line&&last.count>1?` (${last.count} more since the last line)`:''}`);})
        .finally(()=>{this.proving.delete(id);this.manager.enforceAdmission();});
      this.proving.set(id,run);
    }
    return Promise.allSettled([...this.proving.values()]);
  }
  // Reading a wallet revision is not an acknowledgement. applied requires all local circuit closes to succeed,
  // no allocation in flight, and the egress map committed. Serialize refresh + persistence so a newer revision
  // cannot be attached to an older map. A failed map write publishes no acknowledgement at all.
  snapshot(){
    const op=(this.snapshotTail||Promise.resolve()).catch(()=>{}).then(async()=>{
      const wallet=this.admission.wallet;wallet?.refresh();this.manager.enforceAdmission();this.router?.revoke(id=>this.admission.allows(id));
      await this.egress.write();
      await this.status.set('status',{version:2,updatedAt:this.now(),authorizationRefresh:this.authorizationRefresh,
        ...(wallet?{walletAdmission:{...wallet.status(),applied:this.manager.admissionSettled()}}:{}),
        apps:this.manager.status().map(app=>({...app,leaseUntil:this.admission.leases.get(app.deploymentId)?.validUntil||0,proofUntil:this.admission.proofs.get(app.deploymentId)?.validUntil||0,...(wallet?{walletUntil:this.admission.walletUntil(app.deploymentId)}:{})}))});
    });this.snapshotTail=op;return op;
  }
  admit(){return this.snapshot();}
  async start(){
    this.admission.wallet?.refresh();await this.refreshAuthorization();await this.refreshProofs();if(this.closed)throw new StartupCancelled();await this.snapshot();
    // a stop during that last write: close() has run, so no timer may be created now (five intervals held the process forever)
    if(this.closed)throw new StartupCancelled();
    this.timers=[setInterval(()=>{void this.admit().catch(e=>this.log(e.message));},1000),
      setInterval(()=>void this.refreshAuthorization(),15000),
      setInterval(()=>void this.refreshProofs(),5000),
      setInterval(()=>{if(this.publishing||this.closed)return;this.publishing=true;void Promise.allSettled([...this.manager.apps.values()].map(app=>this.manager.publishApp(app))).finally(()=>{this.publishing=false;});},10000),
      setInterval(()=>void this.manager.reconcile().catch(e=>this.log('circuits: '+e.message)),5000)];
    void this.manager.reconcile().catch(e=>this.log('circuits: '+e.message));return this;
  }
  // one close, however often it is asked for: a second caller (a startup unwinding after a stop) waits for the first to finish.
  // Every step is attempted even when an earlier one fails, and a failure rejects the close once all have run.
  close(){if(!this.closing){this.closed=true;for(const timer of this.timers||[])clearInterval(timer);
    this.closing=(async()=>{const failed=[];
      for(const step of [()=>this.manager.close(),()=>this.snapshot(),()=>this.router?.close()])try{await step();}catch(e){failed.push(e);}
      if(failed.length)throw cleanupFailed('privacy agent close',failed);})();}
    return this.closing;}
}

// The host-service block's preflight (B2/B3/B7, hs-transport-review): -> {config} to start them, {refused} (logged; host
// services only), or {} when there is none. Refused: a block this release cannot validate; a worker path that is not an
// existing file (a release that did not ship host-service-ingress.mjs); a runner that is not exactly keccak256 of this
// host's configured endpoint bytes (the names would not be the registry's - e.g. a trailing slash the gate strips).
export function hostServicesPreflight({block,workerModule,runner,endpoint,exists=f=>{try{return fs_sync.statSync(f).isFile();}catch{return false;}}}){
  if(block===undefined)return {};
  let config;try{config=validateHostServicesTransport(block);}catch(e){return {refused:'invalid hostServices block: '+e.message};}
  if(typeof workerModule!=='string'||!path.isAbsolute(workerModule)||!exists(workerModule))return {refused:`the host-service ingress worker is missing (${workerModule||'enclaveNetwork.serviceWorkerModule unset'})`};
  if(!/^0x[0-9a-f]{64}$/.test(String(runner||''))||/^0x0{64}$/.test(runner))return {refused:'the runner is not a registry id'};
  if(endpoint!==undefined&&keccak256(toBytes(String(endpoint)))!==runner)return {refused:'the runner is not keccak256 of this host\'s endpoint exactly as configured (the derived names would not be its registry names)'};
  return {config};
}

// NATIVE DESKTOP STARTUP (native-startup-overlay.mjs; docs/operations/native-desktop-startup.md, "Installed-agent startup
// bridge"). A native desktop guest starts before its owner's sealed secrets arrive, and they arrive through its own route:
// until then it answers readiness with 503 and the partition manager's regular splice refuses it. The NucBox's installed
// agent has carried both halves as a separate overlay file since 2026-10-26; here they are the agent's own.
//   guestProbeFor(expected): the probe for an app. An explicit desktop expectation gets probeNativeGuest: its route probe
//     keeps the app's name in the TLS hello (circuit ingress shares the provider's 443) and takes 503 as "verified, not
//     ready" only on the pinned attested key with the configured-secret expectation. Every other app: probeGuest, unchanged.
//   nativeAppForward({starting,normal,...}): the app forwarder. Only on a host with the local Shield manager's starting
//     transport (`starting`, Windows) is `normal` wrapped: a desktop app whose current admitted proof says not ready is
//     forwarded, TLS only, to its starting guest and rechecked while it lasts; ready guests and every other app go to
//     `normal` after the same checks. Its plan() keeps the ingress thread (ingress-thread-host.mjs) for them.
export const guestProbeFor=expected=>expected?.requiresDesktop===true?probeNativeGuest:probeGuest;
export function nativeAppForward({starting,normal,expected,proof,authorize}){
  return starting?nativeStartupForwarder({expected,proof,authorize,open:starting,normal}):normal;
}
// A whole-VM app's connections go to its VM; every other app's go where they always did.
const wholeVmForward=(snpVm,forward)=>snpVm?(socket,id)=>(snpVm.handles(id)?snpVm.forward:forward)(socket,id):forward;
export async function runPrivacy(configFile){
  const cfg=JSON.parse(await fs.readFile(configFile,'utf8'));
  // an EMPTY app list runs only for this host's own public service roles (below: a valid hostServices block and the platform
  // host policy on); without them it is refused exactly as before
  if(cfg.version!==2||!Array.isArray(cfg.apps)||cfg.apps.length>256||!path.isAbsolute(cfg.directory))throw new Error('version 2 app configuration required');
  if(!cfg.apps.length&&cfg.enclaveNetwork?.hostServices===undefined)throw new Error('version 2 app configuration required');
  if(!cfg.enclaveNetwork||typeof cfg.enclaveNetwork!=='object')throw new Error(NETWORK_REQUIRED);
  // each line carries its UTC time: a cut stream has to be matched against circuit events, and the log had none
  const log=message=>console.error(new Date().toISOString().slice(11,19)+' [privacy] '+message);
  const retired=RETIRED_SETTINGS.filter(k=>k in cfg);
  if(retired.length)log(`ignoring retired TUNA-era settings: ${retired.join(', ')}`);
  const readJSON=async file=>JSON.parse(await fs.readFile(file,'utf8'));
  let key=cfg.operatorKeyFile?(await fs.readFile(cfg.operatorKeyFile,'utf8')).trim():(await readJSON(cfg.operatorConfigFile)).registryKey;
  const account=privateKeyToAccount(key);key=null;
  // An app's route is decided by its owner's v5 network policy (read from the relay), never by this file: per-app TUNA
  // settings (walletsFile, ownerPolicyFile, internetMode) are ignored.
  const loadApp=async item=>{
    const expected=await readJSON(item.expectedFile);
    if(!expected.appRef||typeof expected.configCid!=='string'||!/^0x[0-9a-f]{64}$/.test(item.deploymentId)||!Array.isArray(item.names)||!item.names.length)throw new Error('explicit app expectations and names required');
    validateAppNames(item.deploymentId,item.names);
    if(item.publishToMirror!==undefined&&typeof item.publishToMirror!=='boolean')throw new Error('publishToMirror must be true or false');
    if(item.startupEgress===true&&(expected.requiresConfigSocketServer!==true||expected.requiresSecretsV1!==true))throw new Error('startup egress needs a configured secret command');
    if(expected.snpVm!==undefined&&!validSnpVmExpectation(expected))throw new Error('a whole-VM app needs its port, image and launch measurements');
    return {...item,expected};
  };
  const apps=[];
  for(const item of cfg.apps)apps.push(await loadApp(item));
  let verifySnp;
  if(cfg.verifierModule){if(!path.isAbsolute(cfg.verifierModule))throw new Error('local verifier module required');verifySnp=(await import(pathToFileURL(cfg.verifierModule).href)).judge;}
  const windows=process.platform==='win32';let linux,shield,hostProof,pvm,linuxHost,linuxHostProof;
  if(cfg.pvm){
    // a pVM host (a phone's protected VM): the relay's own pins for the tier, and the loopback port of the VM's TLS app port
    const hex=(xs,re)=>Array.isArray(xs)&&xs.length&&xs.every(x=>re.test(x));
    if(!hex(cfg.pvm.codeHashes,/^[0-9a-f]{64}$/)||!hex(cfg.pvm.authorityHashes,/^[0-9a-f]{128}$/)||!hex(cfg.pvm.runtimeIds,/^[0-9a-f]{64}$/))
      throw new Error('pvm needs codeHashes, authorityHashes and runtimeIds (the tier\'s pins)');
    pvm={appPort:pvmAppPort(cfg.pvm),codeHashes:cfg.pvm.codeHashes,authorityHashes:cfg.pvm.authorityHashes,runtimeIds:cfg.pvm.runtimeIds};
    if(cfg.guestd||cfg.upstream||cfg.shield||cfg.linux)throw new Error('a pVM host takes no guest manager, upstream, Shield or Linux configuration');
  }else if(windows){
    if(!cfg.shield?.policyFile||!cfg.shield?.tpmBinary||!cfg.shield?.tpmSha256)throw new Error('independent Shield platform and TPM pins required');
    shield=await readJSON(cfg.shield.policyFile);hostProof=new ShieldHostProof({binary:cfg.shield.tpmBinary,sha256:cfg.shield.tpmSha256,policy:shield});
  }else if(cfg.linuxHost){
    // a Linux host without a confidential processor (docs/design/linux-shield-host.md; LAB): it serves whole-VM apps only,
    // each admitted on a report under the key of this boot, which the host proves to itself through its own TPM
    const lh=cfg.linuxHost;
    if(process.platform!=='linux'||!path.isAbsolute(lh.policyFile||'')||!path.isAbsolute(lh.tpmTool||'')||!path.isAbsolute(lh.tpmDir||''))throw new Error('a Linux host needs its policy file, TPM tool and TPM directory');
    if(cfg.linux||cfg.guestd||cfg.upstream||cfg.shield)throw new Error('a Linux host takes no SNP, guest manager, upstream or Shield configuration');
    linuxHost=await readJSON(lh.policyFile);
    let busy=Promise.resolve();   // one TPM command at a time
    const tpm=cmd=>(busy=busy.catch(()=>{}).then(()=>new Promise((res,rej)=>execFile('/bin/sh',[lh.tpmTool,...cmd.split(' ')],{maxBuffer:16<<20,timeout:60000,env:{...process.env,ENCLAVE_TPM_DIR:lh.tpmDir}},
      (e,out,err)=>e?rej(new Error('tpm '+cmd.split(' ')[0]+': '+String(err||e.message).trim().slice(0,300))):res(parseToolOutput(out))))));
    const readLog=p=>{if(!/^\/sys\/kernel\/security\/[a-z0-9/_]+$/.test(p))throw new Error('unexpected log path');return fs_sync.readFileSync(p);};
    linuxHostProof=new LinuxHostProof({tpm,readLog,policy:linuxHost});
  }else{
    if(process.platform!=='linux'||!cfg.linux)throw new Error('supported measured host configuration required');
    linux={...cfg.linux,runtime:await readJSON(cfg.linux.runtimeFile),minTcb:await readJSON(cfg.linux.minTcbFile),vcek:await fs.readFile(cfg.linux.vcekFile),kds:false};
  }
  if(linux&&cfg.linux.certChainFile){
    const seedModule=cfg.linux.snpModule?await import(pathToFileURL(cfg.linux.snpModule).href):await import('../relay/snp-verify.mjs');
    const chain=await fs.readFile(cfg.linux.certChainFile,'utf8');
    seedModule.seedCertChain(cfg.linux.product,chain);
    // a whole-VM app's report is judged by this build's own verifier, whatever module judges the host's other guests
    if(cfg.linux.snpModule)seedSnpVmCertChain(cfg.linux.product,chain);
  }
  let agent,networkHost=null;
  if(windows&&cfg.guestd)throw new Error('Linux guest manager configuration on Windows');
  if(!windows&&cfg.shield?.ingress)throw new Error('Windows partition ingress configuration on Linux');
  const guestd=cfg.guestd?new GuestdIngress({...cfg.guestd,expected:id=>apps.find(a=>a.deploymentId===id)?.expected}):
    cfg.shield?.ingress?new ShieldIngress({...cfg.shield.ingress,expected:id=>apps.find(a=>a.deploymentId===id)?.expected,key:id=>agent?.admission.proofs.get(id)?.spkiSha256}):null;
  // a whole-VM app (snp-vm-app.mjs) is its own SEV-SNP VM on this host: routed to the loopback port its expectation names
  const snpVm=(linux||linuxHost)?new SnpVmIngress({expected:id=>apps.find(a=>a.deploymentId===id)?.expected}):null;
  const scheduleProbe=createProbeScheduler();
  // the node agent's host-wallet allows (enclaveNetwork.walletAdmission.file, written by windows/node/host.mjs): an app is
  // admitted only while its entry is current; a block that is not exactly {file: an absolute path} refuses to start
  const wa=cfg.enclaveNetwork.walletAdmission;
  if(wa!==undefined&&(!wa||typeof wa!=='object'||Array.isArray(wa)||Object.keys(wa).join()!=='file'))throw new Error('enclaveNetwork.walletAdmission must be {file}');
  const wallet=wa?new WalletAllowFile({file:wa.file,runner:cfg.runner,log}):null;
  let wgControl=null,hostServices=null,hostGateTimer=null,paid=null,stopping=false;   // hostServices: hostServiceLifecycle
  // this host's own public service roles (cfg.enclaveNetwork.hostServices, host-service-transport.mjs): checked before
  // anything is bound. A block that does not pass refuses HOST SERVICES only, loudly - the apps this host serves are
  // never taken down by it (hostServicesPreflight)
  const pre=hostServicesPreflight({block:cfg.enclaveNetwork.hostServices,workerModule:cfg.enclaveNetwork.serviceWorkerModule,runner:cfg.runner,endpoint:cfg.endpoint});
  let hostServicesConfig=pre.config;
  if(pre.refused)log('HOST SERVICES REFUSED (apps unaffected): '+pre.refused);
  // ...and they run only while THIS host is admitted by the platform host policy: the same gate as the node and
  // supervisor.js (host-service-gate.mjs), for this host's registry id, on by default for the production chain and address
  // book. Never before a first authenticated admit in this process (a fresh or restarted host, or one whose policy cannot
  // be read, holds them); an explicit refusal (ban, allowlist miss, deregistration) closes them and withdraws their grants,
  // sticky until the admin's admit; a transient outage keeps them within the gate's grace. The exits judge the same policy
  // before every grant (wg-provider), so this is the host's own half, not the only one.
  // The operator's EXPLICIT block (enclaveNetwork.hostServicesPolicy, host-policy-gate-config.mjs) names the policy, its RPC
  // quorum and CARRIERS for the signed document - an imported directory, this host's policy-mirror store (read from disk: the
  // role need not run, nor be admitted, for its own prerequisite), other hosts' policy mirrors - so a cold host loads the
  // anchored policy with every fleet mirror down. Untrusted bytes only: the gate still requires the anchored digest, the
  // book's current owner, the sequence and the bans. Without the block: the platform's default for this chain and book.
  let hostGate=null;
  if(hostServicesConfig){try{const hsp=cfg.enclaveNetwork.hostServicesPolicy,stateDir=path.join(cfg.directory,'host-services-policy');
    const secs=v=>Number(v)>0?Number(v)*1000:null;
    // the gate's chain authority (the block's chainAuthority: the policy's RPC quorum by default, or EXPLICITLY the local
    // verifier) must agree with the environment and the agent's own chain verifier: a mismatch refuses host services only
    const hspc=hsp===undefined?null:hostServicesPolicyConfig(hsp),auth=hostServicesGateAuthority(hspc,{env:process.env,chain:cfg.chain});
    if(auth.refused)throw new Error(auth.refused);
    if(auth.warning)log('host services: WARNING: '+auth.warning);
    if(hspc?.chainAuthority==='verifier')log('host services: platform host policy gate and carriers read through the local chain verifier (no RPC quorum)');
    hostGate=hsp===undefined?createHostServiceGate({env:process.env,chainId:8453,book:cfg.chain?.addressBook||null,hostId:cfg.runner,stateDir,fetch:globalThis.fetch,log})
      :await hostPolicyCarrierGate(hspc,{hostId:cfg.runner,stateDir,fetch:globalThis.fetch,log,
        intervalMs:secs(process.env.ENCLAVE_PLATFORM_HOST_POLICY_INTERVAL_SEC),graceMs:secs(process.env.ENCLAVE_PLATFORM_HOST_POLICY_GRACE_SEC)});}
   catch(e){pre.refused='platform host policy: '+e.message;log('HOST SERVICES REFUSED (apps unaffected): '+pre.refused);hostServicesConfig=null;}}
  // an app-less host has nothing else to run: refused (before anything binds) unless its host services can actually run -
  // a valid block, and a platform host policy that is ON (an "off" policy admits nothing, so it cannot admit host services)
  if(!apps.length){
    if(!hostServicesConfig)throw new Error('version 2 app configuration required: an empty app list runs only this host\'s services, and they are refused ('+(pre.refused||'platform host policy')+')');
    if(!hostGate.enabled)throw new Error('version 2 app configuration required: an empty app list runs only this host\'s services, and they need the platform host policy on ('+hostGate.reason+')');
    log('no apps: running this host\'s services only (they start once the platform host policy admits this host)');
  }
  const stopHostGate=()=>{clearInterval(hostGateTimer);hostGate?.stop();};
  // Everything this daemon owns, closed and AWAITED; every step is attempted whatever an earlier one did, and -> the failures
  // (each logged). The network host is closed LAST and always (enclave-network-host.mjs close(), idempotent): its direct
  // runtime and the qualification canary hold public listeners from startup, and a daemon that keeps them cannot exit. Safe
  // to run again: each close is idempotent and a second call waits for the first, so a stop during startup and the startup's
  // own unwinding (below) release the same set.
  const release=async()=>{const failed=[];
    const attempt=async(what,step)=>{try{await step();}catch(e){failed.push(e);log(`${what}: ${e?.message??e}`);}};
    await attempt('host policy gate',stopHostGate);await attempt('host proof',()=>hostProof?.close());
    await Promise.all([attempt('agent',()=>agent?.close()),attempt('control transport',()=>wgControl?.close()),attempt('host services',()=>hostServices?.close())]);
    await attempt('paid network',()=>paid?.close());await attempt('network host',()=>networkHost?.close());
    return failed;};
  // A stop: everything released, and a release that failed is not a clean stop (exit code 1, after the process is done).
  let stopped=null;    // the signal's release -> its failures, once one arrived
  const close=()=>{stopping=true;stopped=release();
    void stopped.then(failed=>{if(failed.length){log(`stop incomplete: ${failed.length} cleanup step(s) failed`);process.exitCode=1;}});};
  process.once('SIGTERM',close);process.once('SIGINT',close);
  // SIGHUP re-reads the app list: each app's expectation, names and mirror
  // flag, and any new app, and the operator's host-egress offer (enclaveNetwork.hostEgress). Everything is validated before anything changes; no
  // existing circuit is rebuilt (new names apply to circuits built later).
  // An app dropped from the file is left alone (its lease decides its fate).
  const reloadApps=async()=>{try{
    const fresh=JSON.parse(await fs.readFile(configFile,'utf8'));
    if(!Array.isArray(fresh.apps)||fresh.apps.length>256)throw new Error('version 2 app configuration required');
    const next=[];for(const item of fresh.apps)next.push(await loadApp(item));
    // the operator's uplink pace (enclaveNetwork.paceMbps): circuits built from now on use it; running ones keep theirs
    const pace=fresh.enclaveNetwork?.paceMbps??0;
    if(!(typeof pace==='number'&&Number.isFinite(pace)&&pace>=0&&pace<=100000))throw new Error('enclaveNetwork.paceMbps must be a number of Mbps');
    // the operator's host-egress offer applies without a restart (a malformed block is refused before anything changes)
    const egressChanged=!!networkHost?.hostEgress.update(fresh.enclaveNetwork?.hostEgress);
    let added=0,updated=0;
    for(const n of next){
      const cur=apps.find(a=>a.deploymentId===n.deploymentId);
      if(!cur){apps.push(n);added++;continue;}
      if(JSON.stringify(cur.expected)!==JSON.stringify(n.expected)||JSON.stringify(cur.names)!==JSON.stringify(n.names)||cur.publishToMirror!==n.publishToMirror)updated++;
      for(const k of ['expected','names','publishToMirror','expectedFile','startupEgress'])cur[k]=n[k];
    }
    log(`config reloaded: ${apps.length} apps (${added} added, ${updated} changed); mirror apps: `+(apps.filter(a=>a.publishToMirror).map(a=>a.deploymentId.slice(0,10)).join(',')||'none'));
    if(networkHost&&networkHost.runtime.paceMbps!==pace){networkHost.runtime.paceMbps=pace;log(`circuit pacing now ${pace?pace+' Mbps':'off'} (new circuits)`);}
    if(egressChanged){const o=networkHost.hostEgress.offered;
      log('host egress now offered to: '+(!o?'no apps':o.apps==='all'?'all apps':o.apps.map(id=>id.slice(0,10)).join(',')||'no apps'));
      void agent?.manager.reconcile().catch(e=>log('reconcile: '+e.message));}
  }catch(e){log('config reload refused: '+e.message);}};
  process.on('SIGHUP',()=>void reloadApps());
  // Windows has no SIGHUP: the config file's modification time is the signal
  // there (the reconciler rewrites or touches it), and works on Linux too.
  let configStamp=(await fs.stat(configFile)).mtimeMs;
  setInterval(()=>void fs.stat(configFile).then(st=>{if(st.mtimeMs!==configStamp){configStamp=st.mtimeMs;return reloadApps();}}).catch(e=>log('config watch: '+e.message)),30000).unref();
  const starting=windows&&cfg.shield?.manager?startingShieldTransport(cfg.shield.manager,id=>apps.find(a=>a.deploymentId===id)?.expected):null;
  if(apps.some(a=>a.startupEgress)&&!starting)throw new Error('startup egress needs the local Shield manager');
  // Provider registry bootstrap precedes control circuits. App authorization
  // reads use those circuits once available, never the bootstrap reader.
  const directFetch=globalThis.fetch;
  const bootstrap=createProviderBootstrap({chain:cfg.chain,network:cfg.enclaveNetwork,fetch:directFetch});
  const leaseReader=new LeaseReader({...cfg.chain,...(cfg.enclaveNetwork.paid?{includeConnectivity:'auto',includeHostPayout:true}:{}),
    ...(cfg.enclaveNetwork.control===true?{proxy:async()=>{if(!wgControl)throw Error('control transport not started');return wgControl.proxies();}}:{})});
  const providerReader=providerRegistryReader({bootstrap,liveReader:leaseReader,control:()=>wgControl,controlEnabled:cfg.enclaveNetwork.control===true});
  // Prefer control circuits, then the explicitly selected bootstrap. Legacy
  // optional-control hosts retain their existing direct public-record fallback.
  const networkFetch=createNetworkFetch({bootstrap,control:()=>wgControl,controlRequired:cfg.enclaveNetwork.controlRequired,fetch:directFetch});
  // A startup that cannot finish releases what it already holds before it says why: a genuine failure is rethrown as itself
  // (exit 1), and a stop that arrived meanwhile is StartupCancelled - checked after each step that holds resources, so nothing
  // new is created once a stop has been asked for (anything a step in flight made is released here, after it returns). A
  // cancellation whose release failed is not clean: it is that failure (exit 1).
  const unwind=async e=>{stopping=true;const failed=[...((await stopped)||[]),...await release()];
    if(e instanceof StartupCancelled&&failed.length)throw cleanupFailed(e.message+', and releasing what it held',failed);
    throw e;};
  try{
  const network=await createNetworkHost({config:cfg.enclaveNetwork,account,runner:cfg.runner,rpc:cfg.chain?.rpc,addressBook:cfg.chain?.addressBook,authorityPins:cfg.chain?.authorityPins,
    leaseReader,providerReader,directory:cfg.directory,log,fetch:networkFetch,
    authorize:id=>!agent?.closed&&!!agent?.admission.allows(id),
    // owner-name routing pins the key of the CURRENT attested local proof (enclave-network-host.mjs direct.ownerNames)
    attestedKey:id=>!agent?.closed&&agent?.admission.allows(id)?agent.admission.proofs.get(id)?.spkiSha256||null:null,
    forward:wholeVmForward(snpVm,nativeAppForward({starting,expected:id=>apps.find(a=>a.deploymentId===id)?.expected,proof:id=>agent?.admission.proofs.get(id),
      authorize:id=>!agent?.closed&&!!agent?.admission.allows(id),normal:pvm?pvmForwarder(pvm.appPort):guestd?guestd.forward:linuxHost?async socket=>{socket.destroy();}:localAppForwarder(cfg.upstream)}))});
  networkHost=network;
  // a stop that arrived while the host was being created, or a step below that fails, must not leave its listeners open
  if(stopping)throw new StartupCancelled();
  if(cfg.enclaveNetwork.control===true){wgControl=new WgControlTransport({runtime:network.runtime,providers:network.providers,
    probeUrls:(cfg.enclaveNetwork.directories||[cfg.enclaveNetwork.relay]).map(origin=>new URL('/v1/network/providers',origin).href),log});await wgControl.start();
    if(stopping)throw new StartupCancelled();}
  // host services never take the agent (its apps) down: a failure here refuses them, loudly. They follow the platform host
  // policy gate (above): started on its admit, closed (grants withdrawn) on its refusal, started again on the next admit.
  // The first decision is not awaited: a slow or unreadable policy never holds up the apps.
  // The switch (hostServiceLifecycle) never waits for a startup before judging again: a refusal during the first round
  // cancels it (no circuit, grant or timer survives the stop), and only an admit starts a fresh transport.
  if(hostServicesConfig){
    hostServices=hostServiceLifecycle({refusal:()=>hostGate.serviceRefusal(),log,
      create:()=>new HostServiceTransport({runtime:network.runtime,providers:network.providers,grants:network.grants,hostId:cfg.runner,config:hostServicesConfig,log})});
    const judge=()=>stopping?undefined:hostServices.judge();
    hostGate.start();
    void hostGate.check().catch(()=>{}).then(judge);
    hostGateTimer=setInterval(()=>void judge(),2000);hostGateTimer.unref?.();
  }
  // paid providers (enclaveNetwork.paid): the lease must carry the on-chain connectivity authorization
  paid=cfg.enclaveNetwork.paid?await createPaidNetwork({config:cfg.enclaveNetwork.paid,directory:path.join(cfg.directory,'paid'),leaseReader,chainVerifier:cfg.chain?.authority==='verifier'?cfg.chain.verifier:undefined,providers:network.providers,fetchFn:networkFetch,log}):null;
  if(stopping)throw new StartupCancelled();
  agent=new PrivacyAgent({apps,runner:cfg.runner,account,leaseReader,directory:cfg.directory,dns:cfg.dns,network,paid,wallet,log,
    // the route publisher attaches the host's direct-hosting qualification to a direct route (v5)
    qualification:network.direct?.envelope,
    distribute:async(id,value)=>{
      if(!value)return;
      const circuits=agent.manager.apps.get(id)?.circuits.filter(c=>c.healthy&&!c.closed&&c.egress)||[];
      // the paths a publication may leave by: the app's own circuits, else (an app with website-only circuits) the
      // host's Enclave-network control circuits; never the host's own address
      const paths=circuits.length?circuits.map(c=>c.transport==='direct'?fetch:guardedFetch(c.egress,{timeoutMs:5000,publicRecords:true})):wgControl?[guardedFetch(wgControl.proxies,{timeoutMs:8000,publicRecords:true})]:[];
      if(!paths.length)return;
      const tasks=[];
      if(cfg.enclaveNetwork?.directories?.length)tasks.push((async()=>{
        let error;for(const publishFetch of paths){try{
          const client=new DirectoryClient({origins:cfg.enclaveNetwork.directories,fetch:publishFetch,timeoutMs:5000});
          await client.publish('/v1/network/routes',{publication:{version:2,endpoint:cfg.endpoint,policy:value.policy,bundle:value.bundle}});return;
        }catch(e){error=e;}}throw error;
      })());
      // Publishing to Nan's DNS mirror moves an app off the shared route for good
      // (the mirror remembers it), so it is opted into per app, never all at once.
      if(cfg.mirror&&apps.find(a=>a.deploymentId===id)?.publishToMirror===true)tasks.push((async()=>{
        let error;for(const publishFetch of paths){try{
          const post=path=>publishFetch(new URL(path,cfg.mirror),{method:'POST',signal:AbortSignal.timeout(5000),headers:{'content-type':'application/json'},
            body:JSON.stringify({publication:{version:2,endpoint:cfg.endpoint,policy:value.policy,bundle:value.bundle,
              status:agent.manager.status().find(x=>x.deploymentId===id)}})});
          const response=await post('/v1/network/routes');
          if(!response.ok)throw new Error('DNS mirror HTTP '+response.status);return;
        }catch(e){error=e;}}throw error;
      })());
      if(circuits.length)for(const origin of cfg.ipnsRouters||[])tasks.push(delegatedIPNS(origin,circuits[0].egress).publish(value.name,value.ipns));
      const results=await Promise.allSettled(tasks);for(const r of results)if(r.status==='rejected')log('optional discovery transport: '+r.reason.message);
      // no directory took the record and one holds a later delegation for the app: the publisher signs a new one
      if(results.some(r=>r.status==='rejected'&&/route rollback or equivocation/.test(r.reason.message))&&
        agent.publisher.superseded(id,value.bundle.authorization.delegation.epoch))log(`route delegation ${id.slice(0,10)}: refused as older than one the directories hold; the next record is signed under a new one`);
    },
    // Only local attestations need serialization: pinned route probes make no
    // TPM reports and must not delay the 60-second authorization renewal.
    // A route probe pins the TLS key of the app's current local proof (no new
    // guest report); the local proof itself always asks for a fresh report.
    probe:async(id,expected,circuit)=>scheduleProbe(id,!!circuit,async()=>{
      if(circuit&&!agent?.admission.allows(id))throw new Error('no current local guest proof');
      if(linuxHost&&!snpVm.handles(id))throw new Error('a Linux host serves whole-VM apps only');
      return guestProbeFor(expected)({deploymentId:id,hostname:apps.find(a=>a.deploymentId===id).names[0],expected,
      ...(circuit&&agent?.admission.allows(id)?{pinnedSpkiSha256:agent.admission.proofs.get(id).spkiSha256}:{}),
      ...(!circuit&&pvm?{pvm}:!circuit&&windows?{shield,hostSession:await hostProof.get()}:!circuit&&linuxHost?{linuxHostVm:{policy:linuxHost,hostSession:await linuxHostProof.get()}}:!circuit&&snpVm?.handles(id)?{snpVm:{minTcb:linux.minTcb,vcek:linux.vcek}}:!circuit?{linux:{...linux,measurement:expected.measurement,release:expected.release},verifySnp}:{}),
      ...(circuit?routeProbeTransport(circuit,apps.find(a=>a.deploymentId===id)?.startupEgress===true):apps.find(a=>a.deploymentId===id)?.startupEgress===true?{openApp:starting,startupEgress:true}:snpVm?.handles(id)?{openApp:id=>snpVm.open(id)}:guestd?{openApp:id=>guestd.open(id)}:pvm?{openApp:()=>openPvmApp(pvm.appPort)}:{localUpstream:cfg.upstream})});
    })});
  await agent.start();
  }catch(e){await unwind(e);}
  return agent;
}
// The daemon's command line: a genuine startup failure exits 1; a stop during startup (StartupCancelled) exits 0, like a stop
// after it - only once nothing it started is left running, since that is when the process can exit at all.
export function runPrivacyCli(configFile){
  return runPrivacy(configFile).catch(e=>{console.error(e.message);if(!(e instanceof StartupCancelled))process.exitCode=1;});
}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){
  const i=process.argv.indexOf('--config');void runPrivacyCli(process.argv[i+1]);
}
