#!/usr/bin/env python3
# bench4.py <port> : 6 fixed prompts (prose, code, list, long-context), greedy, 256 tokens each.
# Prints per-prompt tok/s and the overall tokens/second (total tokens / total decode time).
import json,sys,urllib.request
port=sys.argv[1]
filler=" ".join(f"Item {i}: the warehouse shelf {i} holds {i*7%97} boxes of part number {1000+i}." for i in range(150))
P=["Describe how a refrigerator works, in three paragraphs.",
   "Write a Python class implementing an LRU cache with get and put, with docstrings and a short usage example.",
   "List ten major rivers with their length and the countries they flow through, as a markdown table.",
   "Summarize the causes of the French Revolution in three paragraphs.",
   "Write a C function that reverses a singly linked list in place, then explain it step by step.",
   "Here is a warehouse inventory.\n"+filler+"\nList the shelves that hold exactly 14 boxes, then describe in two paragraphs how you would reorganize this warehouse."]
def run(p):
    req=urllib.request.Request(f"http://127.0.0.1:{port}/v1/chat/completions",json.dumps({"messages":[{"role":"user","content":p}],"max_tokens":256,"temperature":0}).encode(),{"Content-Type":"application/json"})
    return json.load(urllib.request.urlopen(req,timeout=600))["timings"]
run(P[0])  # warm-up
N=T=0; out=[]
for p in P:
    t=run(p); N+=t["predicted_n"]; T+=t["predicted_ms"]/1000; out.append(round(t["predicted_per_second"],1))
print(out,"overall",round(N/T,1),"tok/s")
