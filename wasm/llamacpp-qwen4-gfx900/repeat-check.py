# same.py SECS: a few prompts over and over, greedy, 3 tokens with their 5 best log-probabilities at full precision: every reply has to equal the first
import json,urllib.request,pathlib,time,sys,collections
S="<|im_start|>user\n%s<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n"
R=pathlib.Path("/home/claude/ruby-gfx900/src-v0.12"); L=(R/"scripts/ruby.py").read_text().splitlines(); doc=(R/"docs/troubleshooting.md").read_text()
Q={"edit":"Rename every variable called `p` to `path` in this code and return the whole code, nothing else.\n\n"+"\n".join(L[60:130]),"sum":"Summarise this document in ten long bullets.\n\n"+doc[:6000]}
def one(q,n,**k):
  b={"prompt":S%q,"n_predict":n,"cache_prompt":False,"temperature":0,"n_probs":5}; b.update(k)
  return json.loads(urllib.request.urlopen(urllib.request.Request("http://127.0.0.1:18590/completion",data=json.dumps(b).encode(),headers={"content-type":"application/json"}),timeout=100).read())
for i in range(300):
  try: one("hi",2); break
  except Exception: time.sleep(2)
import glob,subprocess
def ev():
  p=subprocess.run(["pgrep","-x","llama-server"],capture_output=True,text=True).stdout.split()[0]; r={}
  for g in glob.glob(f"/sys/class/kfd/kfd/proc/{p}/stats_*/evicted_ms"):
    try: r[g.split("stats_")[1][:5]]=int(open(g).read())
    except Exception: pass
  mf=[int(l.split()[11]) for l in open(f"/proc/{p}/stat")]
  return r,mf[0]
import os
def vram(): return [round(int(open(f"/sys/class/drm/card{c}/device/mem_info_vram_used").read())/2**20) for c in (3,5)]
print("start",ev(),"vram MB",vram(),flush=True); last=ev()
seen=collections.defaultdict(collections.Counter); t0=time.time(); n=0
while time.time()-t0<float(sys.argv[1]):
  for t,q in Q.items():
    R0=one(q,3); c=R0["completion_probabilities"]; n+=1; now=ev(); ms=R0["timings"]["predicted_ms"]
    if now[0]!=last[0] or ms>90: print("  request",n,t,"eval ms",round(ms),"prompt ms",round(R0["timings"]["prompt_ms"]),"evicted",last[0],"->",now[0],"major faults",now[1]-last[1],flush=True)
    last=now
    k=tuple(tuple((x["id"],x["logprob"]) for x in p["top_logprobs"]) for p in c); new=k not in seen[t]; seen[t][k]+=1
    if new and sum(seen[t].values())>1: print("DIFFERS request",n,t,[(p["token"],round(p["logprob"],4)) for p in c],flush=True)
  if n%60==0 and False: one(Q["edit"],300,n_probs=0)
print("end",ev(),"vram MB",vram())
print("requests",n,"wrong",n-sum(max(c.values()) for c in seen.values()))
for t in seen: print(t,"kinds",sorted(seen[t].values(),reverse=True)[:8])
