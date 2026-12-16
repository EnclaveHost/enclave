#!/usr/bin/env python3
# rounds.py <log> <draft-n> [last-n-requests=6]: ms per speculative round and tokens per round of the last requests
import re,sys
n=int(sys.argv[2]); last=int(sys.argv[3]) if len(sys.argv)>3 else 6
ev=[];gen=[]
for l in open(sys.argv[1]):
    m=re.search(r'^\s*eval time =\s+([\d.]+) ms /\s+(\d+) tokens',l.split('|')[-1]) if 'prompt eval' not in l else None
    if m: ev.append((float(m.group(1)),int(m.group(2))))
    m=re.search(r'accepted /\s+(\d+) generated',l)
    if m: gen.append(int(m.group(1)))
ev=ev[-last:];gen=gen[-last:]
ms=sum(e[0] for e in ev);tok=sum(e[1] for e in ev);r=sum(gen)/n
print("%.2f ms/round  %.2f tok/round  %.1f tok/s"%(ms/r,tok/r,tok/ms*1000))
