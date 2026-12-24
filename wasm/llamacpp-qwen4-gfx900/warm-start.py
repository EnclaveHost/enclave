#!/usr/bin/env python3
# warm-start.py PORT: wait for the engine, then let it read three long prompts, so that its buffers are there for the first user
import json
import sys
import time
import urllib.request

BASE = f"http://127.0.0.1:{sys.argv[1]}"


def read(tag, words):
    prompt = f"<|im_start|>user\n{tag} " + " ".join(f"item {i} costs {i * 7 % 101}," for i in range(words)) + "<|im_end|>\n<|im_start|>assistant\n"
    body = {"prompt": prompt, "n_predict": 24, "temperature": 0, "cache_prompt": False}
    r = urllib.request.Request(BASE + "/completion", data=json.dumps(body).encode(), headers={"content-type": "application/json"})
    t = json.loads(urllib.request.urlopen(r, timeout=300).read())["timings"]
    return t["prompt_n"], t["prompt_ms"] / 1000


for _ in range(150):
    try:
        if json.loads(urllib.request.urlopen(BASE + "/health", timeout=5).read()).get("status") == "ok":
            break
    except OSError:
        pass
    time.sleep(2)
else:
    sys.exit("the engine did not come up")
for i in range(3):
    n, s = read(f"warm-up {i}", 640)
    print(f"warm-up: {n} tokens read in {s:.2f} s", flush=True)
