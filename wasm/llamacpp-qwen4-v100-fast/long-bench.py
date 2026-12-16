import json,urllib.request,sys
port=sys.argv[1]; n=int(sys.argv[2]) if len(sys.argv)>2 else 200
filler=" ".join(f"Item {i}: the warehouse shelf {i} holds {i*7%97} boxes of part number {1000+i}." for i in range(n))
msg="The secret code word is PELICAN-42. Remember it.\n"+filler+f"\nWhat was the secret code word, and how many boxes does shelf {n*3//4} hold? Then explain in a paragraph why the sky is blue."
req=urllib.request.Request(f"http://127.0.0.1:{port}/v1/chat/completions",json.dumps({"messages":[{"role":"user","content":msg}],"max_tokens":120,"temperature":0}).encode(),{"Content-Type":"application/json"})
d=json.load(urllib.request.urlopen(req,timeout=600)); t=d["timings"]
print(repr(d["choices"][0]["message"]["content"][:110])); print("prompt_n",t["prompt_n"],"prompt tok/s",round(t["prompt_per_second"],1),"decode tok/s",round(t["predicted_per_second"],1),"expected boxes",(n*3//4)*7%97)
