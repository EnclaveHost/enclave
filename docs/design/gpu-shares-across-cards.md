# GPU shares across cards

Status: DESIGN plus a first build-out on branch `gpu/multi-card-shares` (which sits on the
candidate llama.cpp pin, `engine/llamacpp-pin-qwen4`). Nothing here is deployed. The
"Built so far" section at the end says exactly what exists and what was measured.

## What we want

A machine has whatever GPUs it has: one H200, two V100s, a V100 and an 8 GB card, eight
16 GB MI25s. A deployment buys what it buys today, a share of compute (TFLOPS) and of
memory (GB). The platform turns that into a placement on the machine's cards and the engine
runs it. At the minimum every card contributes its memory; where the work allows, every
card contributes its compute.

## What exists (read 2026-12-16)

- `supervisor.js`: an app states `vramGb` and `gpuTflops` "of ONE GPU card". They become
  one number, `gpuShare = max(vramGb / CARD_VRAM_GB, gpuTflops / CARD_TFLOPS)`, rounded up
  to a percent. `allocGpu` best-fits that share on a single card. `gpuCards` tracks
  `vramFree` and `computeFree` per card, but `CARD_VRAM_GB` and `CARD_TFLOPS` are one value
  for the whole node (cards assumed identical; `CARD_TFLOPS` is a rated figure, 989 for an
  H200).
- A multi-card handle already exists, for shielded cards only: `_shieldedPool` reserves the
  same share on every pooled card and returns `{pooled, cards: [{cardId, computeShare,
  vramGb}]}`; `releaseGpu` walks `h.cards`.
- `wasm/wasm_manager.py`: a GPU tenant's process gets MPS caps from the share
  (`CUDA_MPS_ACTIVE_THREAD_PERCENTAGE`, `CUDA_MPS_PINNED_DEVICE_MEM_LIMIT=0=...M`, one
  device). With the arbiter live (`wasmtime-nn-arbiter.patch`) tenants instead take
  weighted TURNS per compute quantum, queue per card, weight = share; it is fail-open and
  does not depend on the card's vendor.
- VRAM and RAM ledgers; the RAM ledger now charges a GPU tenant for model tensors that
  stay on the host (`_gguf_host_bytes`).
- Engine: llama.cpp splits a model's layers over the devices it is given
  (`split_mode`, `tensor_split`), and its scheduler has a pipeline switch. The shim
  (`wasm/llama-shim`) loads onto whatever is visible with default settings and has no way
  to say how much of the model goes where. The toolchain builds CUDA only.

## How the two resources compose

**GB adds up across cards, almost for free.** Each card holds a contiguous block of whole
layers. A token crosses from card to card once per boundary, carrying its activations (a
few kilobytes per row). Expert-level or tensor-level splits also spread memory but pay an
exchange in EVERY layer; they are not needed to use memory and are out of scope here.

**TFLOPS adds up for throughput, not for one stream.** A token visits the layers in order,
so for one stream the time is the SUM of the time spent on each card:

    t_token = sum over cards i of ( work_i / speed_i ) + hops

Three cards of speed s behave like s for one chat. When several batches are in flight
(concurrent chats, sub-agents, the chunks of a long prefill) each card can work on a
different one, and throughput tends to

    1 / max over cards i of ( work_i / speed_i )

So the same hardware has two different "TFLOPS" depending on what the tenant does, and the
layout that is best for one is not best for the other: latency wants the work on the
fastest card, throughput wants work proportional to speed.

**One stream can borrow other cards' compute only by speculating.** Measured on
Qwen4-35B-A3B with its DFlash2 draft (which reads the target at layers 20, 24, 28, 32 and
36 of 40):
- the draft model on another card can overlap the last four layers and the vocabulary
  readout of a verify pass: about 2 ms of a 20 ms round (estimate from single-card kernel
  times);
- a second FULL copy can verify an alternative draft branch (not built; needs state synced
  between copies each round);
- starting the next round early on the first cards of a chain does not work with this
  draft: its last tap is at layer 36.

## Units: sell what was measured

Rated TFLOPS predicts this workload badly. Decoding is thousands of 20-50 us kernels, so
it is bound by per-kernel latency as much as by arithmetic: a V100 rated 113 TFLOPS (the
shielded worker's own log) decodes Qwen4-35B at 78 tok/s plain, and an AMD card with the
same rating on another backend would not. So:

- each card gets a MEASURED speed for the engine build it runs, from a short probe at boot
  (the shielded worker already does this: "field GEMM throughput ... measured"). The probe
  result is expressed in the existing unit so the ledger, the catalog and the price do not
  change shape: `cardTflops_i`.
- cards stop being identical: `gpuCards[i]` carries its own `vramTotal` (the field exists)
  and `tflops`.
- a share of a card is still a fraction of that card. What changes is that a deployment's
  ask may be met by fractions of several cards.

## The grant and the plan

A **grant** is what the allocator reserves:

    { cards: [ { cardId, vramGb, computeShare } ... ], cpuShare }

the shape `_shieldedPool` already returns. A single-card grant is the one-element case, so
every existing path keeps working.

A **plan** is what the engine is told to do with a grant, for one model:

    { replicas: R,
      stages: [ { cardId, vramGb, layers: [first, last] } ... ],   # per replica
      draft: cardId | "host",
      hostBytes: N }

Rules, in order:
1. **Fit first.** Layers are placed in order onto the granted cards so that each card's
   block, plus its share of session state and working buffers, fits its `vramGb`. If the
   model does not fit the grant, the launch is refused with the shortfall, as today.
2. **Then spread, then pack.** If the grant holds more than one full copy, make copies
   (replicas). Streams are spread over replicas first; a replica starts batching only when
   every replica is busy. A sub-agent goes to its parent's replica unless it is saturated
   (it shares the parent's prompt prefix, which is free to reuse there and a prefill
   elsewhere). A stream stays where its state is; rebalancing happens between turns.
3. **Within a split replica, order cards by speed** so the fastest card holds the most
   layers its memory allows (latency), and turn the engine's pipelining on so the others
   work whenever a second batch exists (throughput).
4. **Drafting backs off under load.** A speculative round spends about four rows for about
   2.4 tokens; plain decoding gets a token per row. With idle capacity drafting is free
   speed, at saturation those rows are another stream's tokens.
5. **The draft model** goes on a card that is not running the last layers, when one has
   room, else beside them, else on the host.

What the tenant is told is what the plan delivers, because two numbers cannot say it:
single-stream speed and saturated throughput for the model, computed from the formulas
above with the measured card speeds.

## Enforcement

- Memory: the per-device MPS limit already takes a list (`0=...M,1=...M`); the engine is
  also given the per-card budget and places layers to it, so the limit is a backstop and
  not the mechanism (a CUDA out-of-memory inside compute aborts the process).
- Compute: the arbiter, one queue per card, weight = the tenant's `computeShare` on that
  card. It is vendor-neutral, which MPS is not. A split tenant takes turns on each card it
  touches; a turn is still one compute quantum.

## What is deliberately not in this design

- Splitting experts or single matmuls across cards (an exchange per layer; only pays at
  large batch or in shielded mode, where an exchange per layer already exists).
- AMD. The scheduling above is vendor-neutral, the engine is not: every measurement here
  is CUDA. MI25s mean the Vulkan backend and an unknown amount of porting (the model's own
  operations may not exist there); nothing can be promised until the model has run on one.
- Billing and the on-chain record. Shares stay shares; a multi-card grant is the sum of
  per-card shares at each card's own price. Whether split capacity should be priced like
  whole-card capacity is a product question.

## Build-out order

1. Engine: the shim accepts a per-card split; measured on two real cards. (this branch)
2. Planner: a pure function from cards + model + ask to a plan, with tests. (this branch)
3. Supervisor: per-card `tflops`, `allocGpu` returns multi-card grants for plain cards.
4. Manager: per-device memory limits, the plan in the engine's environment, arbiter queue
   per card.
5. Engine host: replicas and the spread-then-pack router; pipelining on.
6. Probe: measured per-card speed at boot.
7. Draft placement and back-off under load.

## Built so far

(filled in as each step lands)
