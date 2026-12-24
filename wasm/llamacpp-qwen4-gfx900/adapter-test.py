# adapter-test.py PORT: the adapter against a running engine
import json,sys,time,urllib.request
B=f"http://127.0.0.1:{sys.argv[1]}"
S="<|im_start|>user\n%s<|im_end|>\n<|im_start|>assistant\n"
def gen(p,n=200,**o):
    r=urllib.request.Request(B+"/api/generate",data=json.dumps({"model":"qwen4-35b-a3b","prompt":p,"raw":True,"stream":True,"options":{"num_predict":n,**o}}).encode(),headers={"content-type":"application/json"})
    t=time.time(); text=""; last=None; k=0
    with urllib.request.urlopen(r,timeout=300) as f:
        for l in f:
            v=json.loads(l); k+=1; assert "error" not in v,v; text+=v["response"]; last=v
    return text,last,time.time()-t,k
for i in range(120):
    try: print(json.loads(urllib.request.urlopen(B+"/v1/models",timeout=5).read())["data"][0]["id"]); break
    except Exception: time.sleep(3)
t,l,s,k=gen(S%"What is 17 times 23? Answer with the number only.",600,temperature=0); print(repr(t[-120:]),l,f"{s:.1f}s {k} lines"); assert l["done"] and "</think>" in t and "391" in t.split("</think>")[1] and l["done_reason"]=="stop"
t,l,s,k=gen(S%"Count to 100."+"<think>\n\n</think>\n\n",20,temperature=0.7,top_p=0.9,top_k=40); print(repr(t),l); assert l["done_reason"]=="length" and l["eval_count"]==20
t,l,s,k=gen(S%"Write a Python class for an LRU cache with tests."+"<think>\n\n</think>\n\n",400,temperature=0.7,top_k=40); print(f"{l['eval_count']/s:.0f} tok/s including the prompt")
print("ADAPTER OK")
