#!/usr/bin/env python3
# head-check.py <port> [max_tokens]: varied greedy prompts, for a server started with GGML_CUDA_HEAD_CAND_CHECK=1
# (GGML_CUDA_DISABLE_GRAPHS=1): the server log then counts the outputs that were not the full-scan argmax.
import json,sys,urllib.request
port=sys.argv[1]; mt=int(sys.argv[2]) if len(sys.argv)>2 else 300
P=["Explain the difference between TCP and UDP to a beginner.",
   "Write a Rust function that parses a CSV line with quoted fields, with tests.",
   "Schreibe eine kurze Geschichte über einen Leuchtturmwärter und einen Sturm.",
   "Écris une recette détaillée de ratatouille, avec les quantités.",
   "写一首关于秋天的短诗,然后用三句话解释它的意象。",
   "List the first 40 prime numbers, then the squares of the first 20 integers.",
   "Give a JSON object describing a fictional company with 5 employees (name, role, salary, start date).",
   "Translate into Spanish, Italian and Portuguese: 'The quick brown fox jumps over the lazy dog near the quiet river.'",
   "Write a SQL schema for a library system and three example queries with explanations.",
   "Derive the quadratic formula step by step, showing every algebraic manipulation.",
   "Write a bash script that backs up a directory with rsync, rotates 7 daily copies and logs errors.",
   "Describe the life cycle of a star from nebula to remnant, with typical time scales.",
   "Write a dialogue between a skeptical customer and a car salesman, about 20 lines.",
   "Explain how a hash map handles collisions, then show a tiny implementation in C.",
   "Tell me twelve unusual facts about octopuses, numbered.",
   "Write a limerick, a haiku and a sonnet's first quatrain about coffee.",
   "Summarize the plot of Hamlet in exactly ten sentences.",
   "Write a YAML docker-compose file for nginx, postgres and redis with healthchecks, and comment each service.",
   "Напиши краткое объяснение того, как работает фотосинтез.",
   "日本の四季について、それぞれ二文で説明してください。"]
n=0
for p in P:
    req=urllib.request.Request(f"http://127.0.0.1:{port}/v1/chat/completions",json.dumps({"messages":[{"role":"user","content":p}],"max_tokens":mt,"temperature":0}).encode(),{"Content-Type":"application/json"})
    d=json.load(urllib.request.urlopen(req,timeout=900)); n+=d["usage"]["completion_tokens"]
print("generated",n,"tokens over",len(P),"prompts")
