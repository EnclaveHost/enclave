# Qwen4-35B-A3B on a V100: fast path for llama.cpp (candidate)

`llamacpp-qwen4-v100-fast.patch` is a CANDIDATE. It is not applied by
`.github/workflows/llamacpp-toolchain.yml`, is not part of any released engine,
and is not a deployed capability.

- Base: upstream llama.cpp `62e9a6c` (the commit that carries the `qwen4exp`
  architecture and the DFlash2 draft path). The toolchain pins `ddd4ec1`; the patch
  does not apply there. Adopting it means moving the pin first.
- Scope: `ggml/src/ggml-cuda`, `src/llama-*`, `src/models`, `common/speculative.cpp`,
  `tools/server/server-context.cpp`. Everything is off unless its environment
  variable is set; with none set the output is the stock path's.
- Hardware: tuned and measured on one Tesla V100 (sm_70). Nothing here was measured
  on the fleet's sm_86 / sm_90 cards, and nothing is NVIDIA-format specific: the
  model is the standard Q4_K_M GGUF (IQ4_XS / Q5_K experts, Q8_0 dense).
- Not covered: the shielded (masked offload) engine. These kernels run on plain
  activations; none of them has been composed with `wasm/ggml-shielded`.

Measured 2026-12-16, same card, one server at a time, greedy, 256 tokens per prompt:

| | six prompts, six runs (tok/s) | mean | 26 prompts |
|---|---|---|---|
| this patch, `serve-gpu35.sh` | 194.2 - 196.9 | 195.7 | 181.6 - 182.0 |
| ninfer-volta as served (adaptive DFlash2) | 183.0 - 195.6 | 189.8 | 175.4 - 175.6 |
| same build, no switch set, draft 3 | 138.0 | | |

`llamacpp-qwen4-v100-fast/` holds the launcher with every switch and its reason
(`serve-gpu35.sh`), the benchmark scripts, and `failed-attempts/` (kernels that were
correct but slower, kept with their measurements). The engineering log follows.

---

# Fork engine work log (uncommitted changes in /vm/nn2code/llama-src-new, commit 62e9a6c)

State on 2026-12-16 (after the fifth pass, below). Goal: match the ninfer build on this V100 (bench4.py). Not reached:
bench4: 185-186 tok/s (ninfer as served 182.7-201.4 over eleven runs, mean 191.7). bench-big.py (26 prompts, 6850 tokens):
174.3-175.0 tok/s against 174.3-176.5 for ninfer. See the eighth pass: the 190 of the seventh was one lucky text.

## Files
* `engine-changes.patch`: `git diff` of the fork, no diagnostics. New files are not in it: `hc-mix.cu/.cuh`,
  `ffn-ctl.cu/.cuh` (copies here), `mmid-volta.cu/.cuh` (old prototype, off).
* `engine-changes.with-diagnostics.patch`, `ggml-cuda.cu.with-diagnostics`: the same plus the temporary timers
  (GGML_CUDA_OP_TIMING with OPSEQ_NT/OPSEQ_LO/OPSEQ_HI and GGML_CUDA_DISABLE_GRAPHS=1, GGML_CUDA_GRAPH_TIMING,
  GGML_CUDA_DUMP_NODES, LLAMA_HOST_TIMING, LLAMA_REUSE_DEBUG, LLAMA_SPEC_LOG_CONF) for the next round of profiling.
* `serve-gpu35.sh`: launcher with the fast configuration. `exp.sh`, `bench4.py`, `alpos.py`, `outs.py`, `probs.py`,
  `long-bench.py`, `tf-eval.py` + `tf-cmp.py` (teacher-forced equivalence), `spec-sim.py` (verify-length policies),
  `dflash2-add-head.py` (draft GGUF with a Q4_0 copy of the target head), `token-freq.py`.

## Fast configuration (195.7 tok/s on bench4 after the tenth pass, see the end; 164.8 at this write-up; 133.4 at the start of this work)
env GGML_CUDA_FUSION_HCMIX=1 GGML_CUDA_FUSION_FFNCTL=1 LLAMA_GRAPH_SHAPE_SLOTS=16
args -bs --spec-type draft-dflash2 --spec-draft-n-max 3 -ngld 99 -md dflash2/out/Qwen4-35B-A3B-DFlash2-q8_0-headq4.gguf

## What each change gave (ms per DFlash2 round, draft length 3)
* bit-identical, on by default: shared Q8 activations between matmuls of one input, gated norm in one kernel,
  greedy chains without truncation samplers: 20.5 -> 19.3 on the default build
* GGML_CUDA_FUSION_FFNCTL (router + shared gate, shared expert in two kernels, weighted expert sum): about -1.1
* GGML_CUDA_FUSION_HCMIX in three kernels with the combine folded in, tokens interleaved: about -1.3 in total
* -bs (target sampled on the GPU, only the chosen token copied back): -0.6
* draft with a Q4_0 head: -0.2 (acceptance 2.64 -> 2.63)
* LLAMA_GRAPH_SHAPE_SLOTS: the draft context no longer rebuilds its graph at every call, verify batches of varying
  length no longer recapture: about -0.2, and a precondition for adaptive verify lengths

## Measured facts worth keeping
* A kernel launch inside a CUDA graph costs about 1.6 us; starting blocks about 2.5 us per 1000 blocks.
* Small kernels are bound by latency: process the tokens of a batch side by side (13.1 -> 8.7 us for a 2 MB matmul),
  one cold weight read per thread, no fat threads. Parallel streams inside a graph and prefetching did not help.
* Dense Q8_0 matmuls of 8 MB and more are at the memory limit (about 600 GB/s) in the stock MMVQ kernels.
* The expert kernels are bound by instructions: with every pair reading one expert they still take 74-82% of their
  time. Five grouped / shared-decode variants were all slower than mul_mat_vec_q_moe (55 us gate+up, 44 us down at
  4 tokens); the last ones are in the with-diagnostics history only.
* The engine is not batch-size invariant: the unchanged build agrees with itself on 95.6% of top tokens between
  1-token and 4-token steps. The fused kernels are inside that noise (tf-eval.py).
* ninfer (request log): 4-row rounds 14.7 ms, 8-row rounds 17.2 ms, i.e. 0.63 ms per extra verified token against
  about 1.75 ms here; it verifies 3 drafts on prose and 7 on code. That per-row cost is the remaining difference.
* Did not help: n-gram lookup drafts on this benchmark, larger KV padding, a frequency shortlist for the draft head
  (10-16% of generated tokens fall outside a 32k-64k list), confidence truncation and 3/7 adaptive lengths (+-1%).

## Added after the first write-up
* A kernel that computes a tensor can emit its Q8_1 rounding itself (ggml_cuda_q8_share_put): hc_mix_up does it for
  the mixed stream, the matmuls that read it skip their quantisation kernel (bit-identical, 16.1 -> 16.0 ms).
* Open quality question for the opt-in fused kernels: long-bench.py 600 (11k tokens) answered wrongly ("I don't have a
  secret code word") in 2 of 4 runs with HCMIX + FFNCTL when it followed other requests on the same server, never in 6
  runs without them; a fresh server with them answers correctly, HCMIX alone on a fresh server does not.
  Teacher forcing (tf-eval.py) shows no difference beyond the engine's own batch-size noise. Needs a larger
  evaluation (perplexity, more recall prompts) before the fused kernels become a default.
* Per ninfer's request log its expert kernels cost about what ours do at 4 and at 8 rows; its extra rows are cheap
  because its dense kernels (FP16 tensor cores, tokens as the N dimension) do not grow with the token count, ours
  grow by about 3 ms for 4 more tokens. Largest remaining blocks at 4 rows: the 10 attention layers (31 ops, about
  260 us of real time each), the recurrent mixer's state reads and control matmul, the draft pass (1.8 ms).
* Did not help: 4 warps instead of 2 for 5-8 column MMVQ, a rank-style rewrite idea for TOP_K was not tried.

## Third pass (same day)
* Bit-identical, on by default: one kernel for consecutive GET_ROWS with the same row list (the three state reads of
  a recurrent layer), one kernel for the QSA key pooling chain of an attention layer (FILL .. SCALE, 9 kernels -> 1;
  needs an alloc dep that keeps k_raw until the SCALE, and the member-list RESHAPE exists in the first layer only).
* Opt-in with FFNCTL: the key and value projections of an attention layer (and of the draft) in one kernel.
* Clean build: default 19.1 ms/round (text identical to the old path), fast configuration 15.8 ms/round.
  tok/s depends on which numerically equivalent text the configuration produces: tokens/round was 2.64 before the
  key/value kernel (164.8 tok/s at 16.0 ms) and 2.54 with it (160.8 tok/s at 15.8 ms). Compare ms/round.
* Estimated real time left in the 4-token target step (13.9 ms): experts 3.65, HC mix 2.04, qkv projection 1.24,
  shared expert + weighted sum 0.83, head 0.72, recurrent out 0.71, GDN 0.57, router 0.45, attention kernel 0.44.
* ggml-cuda.cu.with-diagnostics is kept in step with the clean file (q8_share_end_node hooks).

## Fourth pass
* Bit-identical, on by default: the attention output gate (CONT of a view, sigmoid, MUL) in one kernel that also
  emits the Q8_1 rounding for the output matmul; the gated norm of the recurrent layers emits the rounding for ssm_out
  (ggml_cuda_q8_share_put_rows).
* Clean build: default 19.0 ms/round, 137.1 tok/s, text identical to the old path; fast configuration 15.7 ms/round,
  161.7 tok/s at 2.54 tokens/round (recall 3/3 after the benchmark sequence this time).
* Timed work per 4-token target step: 18.4 ms at the start of the third pass, 17.3 ms now.

## Fifth pass (2026-12-16)
Numbers: bench4.py, draft length 3, clean build. Same text in every run of one configuration.

| configuration | tok/s | ms/round | tokens/round |
|---|---|---|---|
| start of this pass (fast configuration) | 161.7 | 15.7 | 2.54 |
| + two-stage ARGMAX for long rows (default, argmax.cu) | 164.9 | 15.4 | 2.54 |
| + GGML_CUDA_HEAD_CAND=1 (draft candidates from the 1-bit scan, exact target head) | 175.2 | 14.9 | 2.62 |
| + GGML_CUDA_MOE_ALIGN=1 and GGML_CUDA_HEAD_CAND=2 with the full-scan fallback (Z0=10): `serve-gpu35.sh` | 179.7-180.1 | 14.6 | 2.62 |
| same with Z0=9 / without the fallback (about 0.1% of tokens are then not the argmax) | 181.3 / 181.9-183.3 | 14.4 | 2.62 |
| default build, nothing opted in (text identical to the old path) | 138.0 | 18.7 | 2.58 |
| ninfer, same card, `--spec-length-policy fixed --draft-tokens 3` | 180.2 | 14.6 | 2.64 |
| ninfer as served (adaptive, draft window 7), three runs | 186.6-190.4 | 15.8-16.0 | 2.95-3.05 |

A round is now: target step 12.75 ms (plus about 0.2 for the fallback scans), draft step 1.39 ms, feature step 0.09 ms;
6 us of host time before the target graph is launched. The gap to ninfer is its adaptive draft length: an extra verified
token costs it 0.68 ms, here 1.5 ms (the expert matmuls alone 0.6), so longer drafts do not pay here (measured again:
lengths {2,3,5}, {3,5}, {3,4,5} with the round costs of this build, 177-184 tok/s, no gain outside the run-to-run spread).

What is new:
* `head-cand.cu` (GGML_CUDA_HEAD_CAND): the 248320 x 2048 head is scanned in a 1 bit per weight copy (sign bits + a
  scale per row, 64 MB, built on first use), about 2% of the rows are scored exactly with the MMVQ dot product, the best
  (or best 16 for the DFlash2 selector) of those is the result. 230-250 us instead of 800 (target, matmul + argmax)
  and 630 (draft, matmul + scale + top-k). The matcher needs the graph to say that the host does not read the logits:
  PAD named `logits_sampled_only` (llama-graph.cpp, all outputs sampled in the graph) and TOP_K named
  `dflash2_topk_only` (dflash2.cpp, no output rows).
  - The filter alone misses: on 20 varied prompts (head-check.py) 9 of 10808 target outputs were not the argmax (0 on
    the bench4 prompts); the token taken instead is nearly always the second best, once it replaced a p=0.96 token.
    Every miss had a winner less than 8 sd above the mean logit of 1024 sampled rows; above 10 sd the true best token
    never scored below 3.39 sd in the filter (cut: 2.25). Level 2 therefore runs the exact scan of every row for a
    token whose winner is below GGML_CUDA_HEAD_CAND_Z0 = 10 sd (7.6% of the outputs on bench4, 17% on the varied
    prompts; the kernels are in the graph and leave at once otherwise). With it: 0 of 10808 differ from the full scan.
    GGML_CUDA_HEAD_CAND_CHECK=1 with GGML_CUDA_DISABLE_GRAPHS=1 repeats that check on any prompt set.
  - Offline numbers (recall*.py in the session scratch, not kept): 1-bit weights with F32 activations, or 2-bit
    weights with coarse activations, have no miss in 6000 positions; both coarse is what misses. Mean-centred rows
    and a scale per column did not help.
* GGML_CUDA_MOE_ALIGN (topk-moe.cu): an expert that several tokens of a batch selected is stored in the same top-k
  slot, so the warps of one block of the expert kernel read the same weights (cache hits, measured in a microbenchmark:
  4 warps on one region 56 us against 174 us on four). Expert kernels -8% at 4 tokens, -13% at 8, the alignment costs
  2.4-3.8 us per call. The order of the slots changes the order of the weighted sum: not bit-identical.

Measured facts added:
* The GPU runs the first kernel of a CUDA graph 6-10 us after cudaGraphLaunch is entered, the launch call (250 us per
  1300 kernels) overlaps with the execution. A chain of tiny kernels runs at 1.7 us per kernel.
* Reads of this card reach 820-840 GB/s (coalesced, 4-8 warps per block); warps of one block that read the same lines
  cost one fetch.
* Emulated 8-bit dot products cost about 1.9 instructions per product here, half2 FMA was twice slower in a test.

Did not help (all removed again, the float-grouped kernel is in failed-attempts/):
* expert kernels: grouped by expert with F32 activations and weights unpacked to float once (slower, 18.9 ms/round:
  the table and activation loads cost more than the products), 4 or 8 rows per block, the tokens of a block that share
  an expert computed by one warp (down kernel +50%), the Q5_K minimum term from the Q8_1 block sums (no change);
* a thread-per-weight-block kernel for the dense Q8_0 matmuls (recurrent output, attention, draft): 14.4-15.1 ms/round
  against 14.4;
* a second filter stage on F32 activations in the head scan: it costs as much as scoring its input exactly.

Not done: the DFlash2 selector tail (about 30 tiny kernels) in one kernel, the feature step merged into the draft
step, 3 magnitude planes in the scan (would let Z0 drop to 8), together an estimated 0.3-0.4 ms per round.

## Sixth pass (2026-12-16, later)
`serve-gpu35.sh` now: 184.2-184.5 tok/s, 14.2-14.3 ms/round, 2.60 tokens/round (182.4 with -lv 5 logging). Recall 3/3.
* GGML_CUDA_HEAD_CAND_PLANES=3: three magnitude planes of the activations in the target's scan (sign and 3 bits instead
  of sign and 1); the true best token then scores higher in the filter and the full scan is needed below 8 sd only
  (GGML_CUDA_HEAD_CAND_Z0=8): it runs for 0.8% of the outputs on bench4, 4% on the varied prompts, and 0 of 10812
  checked outputs differ from the full scan. 179.7 -> 181.4 tok/s. The draft keeps one plane: its acceptance is the same
  with the filtered and with the full head ([0.769, 0.555, 0.402] per position).
* GGML_CUDA_TOPK_RANK=1 (top-k.cu): TOP_K of rows up to 256 values in one rank-by-counting kernel instead of a bitonic
  sort plus a 2D copy; the indexer's 64 scores per token. 181.4 -> 182.2, same text.
* GGML_CUDA_FATTN_SMALL=1 (fattn-small.cu): the attention of a QSA layer for up to 8 queries over a window of up to 1024
  keys lists the keys with a finite mask (64 per token) and works on those; the generic kernels walk the whole window.
  14.4 -> 14.2 ms/round. Against the generic (half precision) kernel on live calls: largest difference 0.4% of the
  largest value of a call (GGML_CUDA_FATTN_SMALL_CHECK=1). Longer contexts use the generic kernels: the row-list
  attention of this fork needs Turing tensor cores and is off on a V100.

Measured:
* Branches of a CUDA graph forked onto a second stream and joined do not overlap on this card (47.4 us against 48.1 in
  sequence, 36.3 for the long branch alone); a dependent tiny kernel in a graph costs about 2 us. So what is left is the
  work of the kernels, not their number: merging the hidden layer of the shared expert into the launch of the router
  changed nothing (removed again).
* The draft step costs 1.37 / 1.64 / 1.82 ms for 3 / 5 / 7 tokens, so drafting 7 and verifying them in two rounds of
  3 does not pay.
* Did not help: the tile attention kernel for these batches (14.9 ms/round), adaptive draft lengths again.

## Seventh pass (2026-12-16, later still)
`serve-gpu35.sh`: 189.8-190.6 tok/s in four runs (14.2 ms/round, 2.70 tokens/round), the same text every run.
ninfer as served, eleven runs over the day: 182.7 186.6 186.8 187.7 189.2 190.4 190.7 197.3 197.7 198.7 201.4
(tokens/round 2.91-3.25: its adaptive length makes its runs differ).
Checks of this configuration: 0 of 10804 target outputs differ from the full scan of the head (bench4 + head-check.py),
the attention kernel within 0.5% of the generic one over 44500 calls, recall 3/3, the long bench4 prompt answered as by
the default build.
* fattn-small.cu now also covers the draft's heads (D = 128) and windows up to 4096 keys under a selection mask (the
  list holds every key of the window: a first version with a 1024-key list dropped keys on the 3.9k-token prompt,
  which showed as a wrong answer and as differences of 10x in the check; the check now prints every 500 calls and the
  longest list). Longer windows gain nothing over the generic kernel, the short ones of the draft do: 184.3 -> 185.6.
* hc_select keeps the best entry of each thread between rounds and no longer counts the sampled rows as candidates:
  the 16 rounds of the draft's top-16 cost a third. 185.6 -> 186.1.
* GGML_CUDA_HEAD_CAND_C1_DRAFT=3.25: a stricter filter for the draft's candidates. On head-check.py (20 varied
  prompts) speed and acceptance are unchanged (172.0 against 171.9 tok/s, 2.407 against 2.411 tokens/round); on bench4
  the long prompt accepts more (2.33 -> 2.64 tokens/round), which is most of 186.1 -> 190.4. A property of that prompt,
  not a general gain.
* Adaptive draft length, again with the costs of this build: lengths {3,4} 186.5-188.7 before the draft filter change
  and 182.5-188.3 after, a per-position acceptance model (LLAMA_SPEC_ADAPTIVE=2) 179-188; on head-check.py 172.2
  against 172.0. Off. The extra row costs 1.6 ms (4 -> 5 tokens) and 2.2 ms (5 -> 6: the attention kernel then needs
  more 1024-thread blocks than the card has SMs).

## Eighth pass (2026-12-16): the 190 was a text variant
* bench4 cannot resolve a few percent. A change of the summation order in fattn-small.cu (reads of four keys overlapped,
  no gain, removed) moved the long prompt from 2.64 to 2.15 tokens/round and bench4 from 190.4 to 182.4 with all
  settings equal. With the kernel as it is now: 185.1-185.9.
* On the long prompt (4096-key window, about 2000 kept keys per query) the generic tensor core attention takes 80 us
  per call, fattn-small 150: GGML_CUDA_FATTN_SMALL_MAXKV defaults to 1024, longer windows use the generic kernel.
  TOP_K by rank is slower than the sort at 512 values (89 against 44 us): kept at 256.
* `bench-big.py`: the 6 bench4 prompts and the 20 of head-check.py, about 6850 tokens.
  fork (`serve-gpu35.sh`, fixed length 3): 174.3, 175.0 tok/s. ninfer as served: 176.5, 175.4, 174.3.
  ninfer is far ahead where the text is predictable (434 against 273 tok/s on the list of primes, 365 against 265 on
  the translation) and behind on most prose; its long drafts are what make the difference there.
* Draft length policies on bench-big.py: LLAMA_SPEC_ADAPTIVE=1 with {3,7} 174.0-174.8, {3,5,7} 173.9;
  LLAMA_SPEC_ADAPTIVE=3 (long drafts after two fully accepted rounds, back to 3 when a long round accepts fewer than
  KEEP): 7/keep 5 174.9, 7/keep 6 175.7, 7 after three rounds 172.6, 5/keep 4 173.9. Inside the spread of the fixed
  length; off in serve-gpu35.sh.

## Ninth pass (2026-12-16): ninfer's source, read for the gap
`serve-gpu35.sh` after this pass: bench4 184.7, bench-big.py 175.1 tok/s, recall 3/3 (ninfer: 191.7 mean / 175.4 mean).
* ninfer's routed expert kernels (grouped_gate_up_decode_v100, grouped_down_decode_v100): pairs grouped by expert, a
  128-thread block unpacks 32 weights per thread to FP16 in shared memory tile by tile and multiplies with
  mma.sync m8n8k4 against the FP16 activations of up to 8 pairs; gate/up leaves its result in FP16 for the down kernel,
  the down kernel adds into the routed sum with the routing weight.
* Ported for IQ4_XS gate/up and Q5_K down (failed-attempts/mmid-tc.cu, byte -> half2 table for the unpack, K order
  chosen so a byte unpacks to two neighbouring halves). Correct at once (text, recall), 8 blocks per SM as intended,
  and slower: gate/up about 85 us and down about 125 us at 4 tokens against 53 and 42 for MMVQ; 15.4 against 14.2
  ms/round, 22.3 against 20.7 at 8 tokens. The unpack to FP16 is the cost, as in the first prototype.
* That agrees with ninfer's own profile (87 us gate/up, 53 us down averaged over its 4- and 8-row rounds): its expert
  kernels are not faster than the ones here at 4 tokens. What it has is that almost nothing else grows with the token
  count: an extra verified token costs it 0.68 ms in total, here about 0.65 ms in the experts and 0.9 ms in everything
  else (shared expert and weighted sum, hyper-connection mix, router, head scan, the dense Q8_0 matmuls, attention),
  each a few us per call and token. Its dense kernels run on the tensor cores with the tokens as one matrix dimension.
  Matching that means the same rewrite for each of those kernels here; not done.
* fattn-small.cu is limited to 5 queries (80 blocks of 1024 threads, one per SM): at 6 and more the blocks wait.
* Also tried after ninfer's volta_gdn_qpn_conv_control kernel: the 12288-row projection, the 64-row control projection
  (extra blocks) and the convolution + silu + history store (epilogue of the thread that has the row) in one kernel
  (failed-attempts/gdn-proj.cu, with the graph reorder it needs in fusion.cu.pre-gdnproj of the session scratch). Same
  text, 60 us against 43 + about 16 for the three kernels, 14.5 against 14.3 ms/round: the convolution and the small
  projection are work (their reads and writes), not launch cost. Removed.

## Tenth pass (2026-12-16): draft length from the draft's confidence — ahead of ninfer

Result, same day, same V100, one after the other (fork: `serve-gpu35.sh` as it is now):

| | bench4, six runs (tok/s) | mean | bench-big (26 prompts) |
|---|---|---|---|
| fork | 194.2 196.1 195.4 196.1 195.4 196.9 | 195.7 | 181.8 181.6 182.0 |
| ninfer (adaptive, as served) | 186.8 190.5 195.6 191.2 183.0 191.7 | 189.8 | 175.6 175.4 |
| fork, fixed draft 3 (ninth pass) | 184.2 184.8 | | 174.8 |

ninfer's earlier eleven bench4 runs had mean 191.7 (182.7 – 201.4): single ninfer runs still reach above the
fork's, the fork's lowest run is above ninfer's mean. Recall test passes (PELICAN-42, 46 boxes, 163 tok/s at a
16k prompt). The text of the six prompts is again another fluent variant (a different number of verified rows per
round moves near-ties, as every batch shape change before); nothing else about the output changes, the target
verifies every token.

What it is: `--spec-draft-n-max 4 --spec-draft-p-min 0.4` with two new switches in `common/speculative.cpp`
(DFlash2 path):
* `LLAMA_SPEC_PMIN_CUM=1`: the threshold is applied to the product of the selector's confidences up to the
  position (the estimate that the whole prefix is accepted) instead of to the position alone,
* `LLAMA_SPEC_PMIN_LO=1`: the first draft token is always kept (an empty draft is a 9.5 ms round for one token).
`--spec-draft-p-min` had been 0 in every run before this pass.

Why it works. The selector's confidence (softmax at the argmax over its top-k) is informative: of 8388 tested
positions, those rated >= 0.9 were accepted 94% of the time, 0.5-0.6 39%, 0.2-0.3 13%. A round costs
11.9 / 13.1 / 14.5 / ~16.2 ms for 1 / 2 / 3 / 4 drafted tokens (20.5 for 7), about 1.5 ms per verified row. So a
row is worth verifying only when its prefix is likely accepted, and the gain is mostly from NOT verifying doomed
rows, plus a fourth row when the draft is sure. Grid (bench4 twice, bench-big):

    n-max:p-min:cum:lo
    3:0:0:0     184.2 184.8  174.8     (fixed 3)
    4:0.3:1:1   190.2 193.0  180.9
    4:0.4:1:1   193.1 195.1  181.4     <- chosen (repeat: 192.0 193.9 180.8)
    4:0.5:1:1   186.0 188.9  180.5
    4:0.6:1:1   186.6 187.7  180.3
    4:0.35:1:2  194.4 195.6  179.7
    4:0.4:1:0   187.3 191.5  178.8
    3:0.4:1:1   184.6 186.1  181.4
    5:0.4:1:1   187.3 190.6  177.8
    5:0.4:1:0   183.8 186.5  174.2
    6:0.35:1:1  186.4 189.5  175.7
    6:0.45:1:1  184.8 188.7  176.9
    7:0.5 per-position (no cum, lo 0): 173.7;  7:0.5:1:1: 180.7
Longer maximum lengths lose: the draft block gets longer for every round, and rows 5-7 are rarely worth 1.5 ms.

`LLAMA_SPEC_CONF_LOG=1` prints the confidence of every drafted position (SPECCONF) and, per verified round, the
number drafted / accepted and a timestamp (SPECACC). Caution when analysing such a log offline: replaying a long-draft
log under a shorter policy is biased (rounds are not independent of the policy); it predicted +20%, the real gain is +6%.

Where an extra token's time goes (op timing, 8 rows against 4, +6.1 ms): expert matmuls 2.6 ms (gate/up 1.4, down
1.2), hyper-connection inject 0.46, head 0.41, qkvz 0.38, weighted sum 0.33, router 0.26, the rest spread thin. The
dense Q8_0 matmuls together are about 1 ms.

Two kernels tried in this pass and removed (failed-attempts/):
* `q8-tc.cu`: dense Q8_0 on the tensor cores from a packed copy of the weights (no FP8 file needed: int8 -> FP16 in
  registers). Flat in the number of columns in isolation (12288 x 2048: 39 us for 4 and 8 columns), but in the model
  the FP16 conversion of the activations is one more launch per input: 15.9 ms rounds against 14.5 (all matrices),
  14.6 (only >= 8192 rows), and no gain at 8 rows either. The FP8 hybrid GGUF idea is dropped with it.
* `moe-collab.cu`: warps of a block whose tokens selected the same expert share one unpack. Correct, 17.9 ms rounds
  against 14.5: the IQ4_XS unpack is 6 `__byte_perm` per 8 weights, there is little to share.
