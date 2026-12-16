#!/usr/bin/env python3
# bench-big.py <port> [ninfer-request-log]: the 6 bench4 prompts (256 tokens) and the 20 head-check.py prompts (300 tokens),
# greedy. tok/s = generated tokens / decode time, summed over the 26 requests. With a ninfer request log the times and the
# rounds come from that log, else from the llama-server timings.
import json,sys,urllib.request,re
port=sys.argv[1]; log=sys.argv[2] if len(sys.argv)>2 else None
filler=" ".join(f"Item {i}: the warehouse shelf {i} holds {i*7%97} boxes of part number {1000+i}." for i in range(150))
P=[("Describe how a refrigerator works, in three paragraphs.",256),
   ("Write a Python class implementing an LRU cache with get and put, with docstrings and a short usage example.",256),
   ("List ten major rivers with their length and the countries they flow through, as a markdown table.",256),
   ("Summarize the causes of the French Revolution in three paragraphs.",256),
   ("Write a C function that reverses a singly linked list in place, then explain it step by step.",256),
   ("Here is a warehouse inventory.\n"+filler+"\nList the shelves that hold exactly 14 boxes, then describe in two paragraphs how you would reorganize this warehouse.",256)]
src=open(__file__.replace('bench-big.py','head-check.py')).read()
m=re.search(r'P=\[(.*?)\]\nn=0',src,re.S); V=eval('['+m.group(1)+']')
P+=[(p,300) for p in V]
def run(p,mt):
    body={"messages":[{"role":"user","content":p}],"max_tokens":mt,"temperature":0}
    if log: body.update({"model":"qwen4-35b-a3b","enable_thinking":False})
    req=urllib.request.Request(f"http://127.0.0.1:{port}/v1/chat/completions",json.dumps(body).encode(),{"Content-Type":"application/json"})
    return json.load(urllib.request.urlopen(req,timeout=900))
run(P[0][0],64)
n0=sum(1 for _ in open(log)) if log else 0
N=T=0; per=[]
for p,mt in P:
    d=run(p,mt)
    if not log:
        t=d["timings"]; N+=t["predicted_n"]; T+=t["predicted_ms"]/1000; per.append(round(t["predicted_per_second"]))
if log:
    R=0
    for i,l in enumerate(open(log)):
        if i<n0: continue
        d=json.loads(l)
        if d.get("event")!="request_done": continue
        c=d["result"]["completion_tokens"]; s=d["timings_seconds"]["decode"]; N+=c; T+=s; R+=d["speculative"]["rounds"]; per.append(round(c/s))
    print("overall %.1f tok/s | %d tokens | tokens/round %.2f | first 6: %.1f | other 20: %.1f"%(N/T,N,N/R,0,0), per)
else:
    print("overall %.1f tok/s | %d tokens"%(N/T,N), per)
