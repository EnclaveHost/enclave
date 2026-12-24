# shield-check.py: with Shield on no request of the app reaches the engine outside, whatever a client claims; with Shield off text does
import json,re,threading,time,urllib.request,urllib.error
B="http://127.0.0.1:18480"; LOG=__import__("os").path.expanduser("~/.local/state/gfx900-engine/server.log")
def tasks(): return len(re.findall(r"launch_slot_: id +\d+ \| task", open(LOG,errors="ignore").read()))
def post(p,b,t=600,**h):
  r=urllib.request.Request(B+p,data=json.dumps(b).encode(),headers={"content-type":"application/json",**h}); return json.loads(urllib.request.urlopen(r,timeout=t).read())
for i in range(60):
  try: ids=[m["id"] for m in json.loads(urllib.request.urlopen(B+"/v1/models",timeout=20).read())["data"]]; break
  except Exception: time.sleep(5)
print("models",ids)
def slow(q,**h):
  # masked replies are slow: streamed, so that the proxies see it is alive. The first words are enough
  r=urllib.request.Request(B+"/v1/chat/completions",data=json.dumps({"model":"qwen4-35b-a3b","messages":[{"role":"user","content":q}],"max_tokens":12,"stream":True,"enable_thinking":False,"tools":False,"web_search":"off"}).encode(),headers={"content-type":"application/json",**h})
  t=time.time(); out=""; notes=set()
  with urllib.request.urlopen(r,timeout=900) as f:
    for l in f:
      l=l.decode(errors="ignore").strip()
      if l.startswith("data:") and l[5:].strip()!="[DONE]":
        try: v=json.loads(l[5:])
        except Exception: continue
        for c in v.get("choices",[]): out+=(c.get("delta") or {}).get("content") or ""
      elif l.startswith(":"): notes.add(l[:70])
  return out,time.time()-t,sorted(notes)[:4]
def chat(q,n=200,**h):
  t=time.time(); r=post("/v1/chat/completions",{"model":"qwen4-35b-a3b","messages":[{"role":"user","content":q}],"max_tokens":n},**h); e=r["enclave"]; k=r["usage"]["completion_tokens"]
  return r["choices"][0]["message"]["content"], k/max(.001,e["decode_ms"]/1000), e["target"], time.time()-t
print(post("/.well-known/enclave-shield",{"on":True})); time.sleep(2)
for tag,h in (("ON",{}),("ON, forged header",{"x-enclave-shield":"off"})):
  a=tasks(); out,d,notes=slow("Say hello in five words.",**h); print(f"{tag:18} {out!r} after {d:.0f} s, outside requests {tasks()-a} {notes}",flush=True); assert tasks()==a and out
print(post("/.well-known/enclave-shield",{"on":False})); time.sleep(2)
for q in ("Write a Python class for an LRU cache with tests.","Explain how a heat pump works, for a homeowner."):
  a=tasks(); t,s,g,d=chat(q,1500); print(f"OFF           {s:6.1f} tok/s target {g!r}  outside requests {tasks()-a}  {t[-60:]!r}"); assert tasks()>a
R=[]
def bg(q): R.append(chat(q,500))
T=[threading.Thread(target=bg,args=(q,)) for q in ("Write a poem about rain.","List ten rivers with one fact each.")]
[x.start() for x in T]; [x.join() for x in T]
for t,s,g,d in R: print(f"OFF, two at once {s:6.1f} tok/s target {g!r} after {d:.0f} s")
assert {g for _,_,g,_ in R}!={"the engine outside the enclave"} and len(R)==2
print("SHIELD CHECK OK")
