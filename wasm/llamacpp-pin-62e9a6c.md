# llama.cpp pin ddd4ec1 -> 62e9a6c (candidate)

Why: Qwen4-35B-A3B needs the `qwen4exp` architecture and the DFlash2 draft path.
`ddd4ec1` has neither, so the engine cannot load the model at all. `62e9a6c` is the
commit `wasm/llamacpp-qwen4-v100-fast.patch` (branch `engine/qwen4-v100-fast`) is
written against.

This branch is a CANDIDATE. Nothing here is released or deployed, and
`Dockerfile.wasmtime` still points at the `ddd4ec14` tarball. `wasm/Dockerfile.wasm`'s
`GGML_CPU_COMMIT` moved with the toolchain pin (the guard test requires them equal),
so the image build is only consistent again once a tarball built at this pin exists
and `ELL_URL` points at it. Do not merge before that.

## The patch stack at the new pin

(Seven patches now: the six re-based ones below and `llamacpp-qwen4-dflash-tap.patch`, added later; see the DFlash2 section.)

| patch | at 62e9a6c | what changed |
|---|---|---|
| TF32 `sed` | applies | - |
| `llamacpp-graph-slot.patch` | re-based | upstream now keeps two graph results on the main scheduler (`gf_res_prev[2]`, `gf_res_prev_active`); a slot's result is alone on its own scheduler, so reuse is `slot or active == res`. New upstream call sites (`output_embd_spans`, the split and copy checks) use `sched_cur()`. A slot's scheduler gets the expert-copy callback. `graph_max_nodes()` lost its argument. |
| `llamacpp-cuda-graph-ptr-update.patch` | re-based | the graph cache eviction moved from `common.cuh` to `ggml-cuda.cu`; `GGML_CUDA_GRAPH_IDLE_SEC` went with it and now also sets upstream's idle grace period. The pointer-update classifier merged without conflict. |
| `llamacpp-sync-instr.patch` | re-based | no conflict, context only |
| `llamacpp-rs-pin-cells.patch` | applies | NOT re-validated: upstream reworked recurrent rollback (`rs_replay`), and whether pinned cells still buy graph reuse there is open |
| `llamacpp-topk-rows.patch` | DROPPED | upstream builds one sampler chain per output row itself, bounded by `n_outputs_max_per_seq`. The shim sets that from `LLAMA_SAMPLER_MAX_ROWS` when `ENCLAVE_GGML_DEV_TOPK` arms the chains. Behaviour change: more output rows of one sequence than the bound is refused (-1), not served from raw logits. The patch's "store logits only when a sampler reduced them" is not carried over. |
| `llamacpp-parallel-copy.patch` | applies | `scripts/test-parallel-copy.py` passes against the pristine pin (3240 cases) |
| `llamacpp-parallel-rows.patch` | re-based, half | the `get_rows` split stays; the concat half is gone, upstream's rewritten concat already spreads over every row |
| `llamacpp-rs-inplace.patch` | DROPPED | upstream redesigned the path (`ggml_gated_delta_net_ext`, replay of pending tokens, states kept in place, snapshot form deprecated). The patch's op and `can_reuse` plumbing have nothing to attach to. The gain it measured on the shielded 27B (+10% plain decode, 16.2 -> 19.5 tok/s speculative) has to be re-measured on upstream's design. |

`wasm/llama-shim/enclave_llama.c`: `mtmd_helper_bitmap_init_from_buf` takes an options
struct now; and the device top-k bound above.

## Checked (2026-12-16, one workstation)

- the six patches apply with `git apply`, in workflow order, to a clean `62e9a6c`, and
  the result is the tree that was built
- CPU build with the workflow's options: `llama`, `ggml-cpu`, `mtmd`
- CUDA build (nvcc 12.9, GCC 14; the workflow uses 12.4): `ggml-cuda` for sm_70, sm_86
  and sm_90 with `GGML_CUDA_FORCE_CUBLAS`
- the shim compiles and exports `ell_mtmd_*` and `ell_graph_perf*`; no `libcuda` in its
  `DT_NEEDED` closure
- Qwen4-35B-A3B Q4_K_M loads on a V100 through the dlopened CUDA module (42/42 layers),
  greedy-continues "The capital of France is" with " Paris. The capital of Germany is
  Berlin. ...", and 4-row steps run on their own graph slot
- `test/ggml-cpu-build-pin.test.mjs`, `test/wasm-cpu-module-patches.test.mjs`

## The shielded backend at the new pin (2026-12-16)

`wasm/ggml-shielded` compiles against the new ggml with no source change. Tested on a
workstation against a scratch `shielded/worker-cuda` worker built from this branch
(V100, loopback TCP, its own port), with the backend and runner built once against the
old stack (`ddd4ec1` + the eight patches) and once against the new one. Same worker,
same calibration files (`metal/shielded-overlay/calib`), `shielded-run`, 8 threads,
prompt "The capital of France is".

| model | pin | completion | offloaded / local | verify fail | decode |
|---|---|---|---|---|---|
| `ggml-test` (q8_0, q4_K) | old, new | - | byte-identical JSON at both pins | 0 | - |
| qwen2.5-0.5b q8_0 (attention only) | old | "Paris. It is the largest city in Europe ..." | 1825 / 0 | 0 | 5.0 ms/tok |
| | new | identical | 1825 / 0 | 0 | (not compared) |
| qwen3.5-0.8b-mtp q8_0 (hybrid) | old | "Paris." | 6811 / 0 | 0 | 8.1, 8.9 ms/tok |
| | new | identical | 6811 / 0 | 0 | 9.9, 9.7 ms/tok |
| qwen3.8-27b-mtp Q6_K_XL (hybrid) | old | "Paris." | 9009 / 0 | 0 | 172.7, 165.3 ms/tok |
| | new | identical | 9009 / 0 | 0 | 171.9, 164.6 ms/tok |

What this says: the masked exchange, the verification and the set of offloaded sites
are unchanged by the pin on these three models, the hybrid ones included.

What it does not say:
- The 27B numbers are an untuned loopback run at about 6 tok/s, far from the deployed
  configuration (compact weights, overlap, the CVM, ~100 tok/s). At that speed the
  in-place saving `llamacpp-rs-inplace.patch` gave could hide in the rest; equal here
  is not proof it is equal there.
- The 0.8b hybrid is 10-20% slower at the new pin in this run (two runs each). The
  cause is not identified; it is the size of the gain rs-inplace measured, but the 27B
  does not show it.
- Only plain greedy decode ran. Nothing here used rollback (`ENCLAVE_GGML_N_RS_SEQ`,
  upstream's `rs_replay`), MTP drafts, the prefix KV, vision, or several sequences.
- `ggml-test` exits 1 with `test.calib` at BOTH pins (no node goes to the shielded
  backend under the scheduler); that is the same before and after, not a pin effect.
- The table above is main's backend. Qwen4-35B, with its own changes, is the next section.

## Qwen4-35B-A3B through the shielded backend at the new pin (2026-12-16)

`shield/qwen4-35b-candidate` is merged into this branch, together with the worker half of
the paired expert exchange (`shielded/worker-cuda/worker.cu`), which the first commit of
that candidate had left out. Backend, runner and a scratch worker were built from this
branch against the engine at `62e9a6c` with the six patches; the model is
`Qwen4-35B-A3B-Q8_0` with `qwen4-35b-a3b-q8.calib` (404 sites). There is no old-pin
comparison for this model: `ddd4ec1` cannot load it.

| configuration | completion | offloaded / local | verify fail | decode |
|---|---|---|---|---|
| experts in the enclave, 6 GB reserve (the `m3-run.sh` settings), "The capital of France is", 32 tokens | "Paris. The capital of France is not London. ..." | 8085 / 0 | 0 | 46.5 ms/tok |
| dense sites on the card, ring + overlap settings, "Explain in one paragraph why the sky is blue ...", 64 tokens | a correct paragraph on Rayleigh scattering | 24648 / 0 | 0 | 81.7 ms/tok |
| the same plus `SHIELDED_EXPERT_OFFLOAD=1 SHIELDED_EXPERT_BATCH=1`, experts of layers 31-39 kept local for VRAM, 32 tokens | the same text as far as it goes | 36136 / 0 | 0 | 167.4 ms/tok |

Each masked run repeated gives bit-identical logits. The expert run adds about 85
exchanges per decode step over the dense one, not the ~500 that one exchange per selected
expert would add, which is what the paired exchange is for; the prefill (17 rows) still
takes the per-expert loop and needs 120 s.

Open, and NOT caused by the pin or by the 35B changes:
- (closed) Masked and local results differed in every run above. Cause: a run with
  `SHIELDED_PORT` pointing nowhere computes the claimed sites on the CPU backend in fp32
  unless `SHIELDED_LOCAL_EXACT=1` keeps the int64 field path; the comparison runs had not
  set it, and `shielded-run.cpp` did not mention it (fixed in its header). With the switch:

  | model, pin | masked vs exact-local logits |
  |---|---|
  | qwen2.5-0.5b, old and new pin | bit-identical, 16 tokens |
  | qwen3.5-0.8b-mtp, old and new pin | bit-identical, 16 tokens |
  | Qwen4-35B, new pin, experts in the enclave | bit-identical, 16 tokens (47.5 ms/tok masked, 792 ms/tok exact-local) |

  Offloaded experts have no exact local form (the MUL_MAT_ID branch falls to fp32 whatever
  the switch says; its comment claimed otherwise and is corrected), so that reference does
  not exist for them. What stands in for it: with `SHIELDED_EXPERT_OFFLOAD=1`, the paired
  exchange (`SHIELDED_EXPERT_BATCH=1`, 3343 exchanges) and one exchange per expert
  (`=0`, 8561 exchanges) give bit-identical logits over 8 tokens, both verified.
- The masked logits of the 0.5b and 0.8b models are not bit-identical between the old and
  the new pin, although the completions are: the operations the engine computes itself in
  fp32 (norms, attention, the recurrent state) changed with 304+ upstream commits.
- Expert offload is slower than keeping the experts in the enclave in this run (167 vs
  82 ms/tok), as it was in the runs of 2026-12-15.
- The engine here is the portable build (`GGML_NATIVE=OFF`, as the toolchain builds it);
  the numbers of 2026-12-15 (39 ms/tok dense) came from a native build and are not
  comparable.
- Rollback by snapshots (`ENCLAVE_GGML_N_RS_SEQ`), the prefix KV and more than one
  sequence did not run. `llamacpp-qwen4-v100-fast.patch` is not applied here and has
  never run with the shielded backend.

### Speculative decoding (DFlash2) with the shielded 35B

`llama-server` built from the engine tree at this pin, the shielded backend loaded through
`GGML_BACKEND_PATH`, the Q8_0 target with experts in the enclave, the DFlash2 draft model
on the enclave CPU (`-ngld 0`), `--spec-type draft-dflash2 --spec-draft-n-max 3`, greedy,
96 tokens per prompt.

First result: it did not run. The draft model's first decode ended in
`blk.3.attn_output.weight: verification FAILED` and a retired link. The backend knows a
weight by its tensor NAME, and the draft model has tensors named like the target's with
the same shape (`blk.N.attn_q.weight`, `blk.N.attn_output.weight`, 2048 x 2048): the
draft's product was exchanged against the target's registered weight. Verification caught
it, so nothing wrong was used; nothing ran either.

Fix on this branch (`ggml-shielded.cpp`, `sh_weight_is_ours`): a calibrated name belongs to
the first weight seen under it; a same-named tensor with other data is never claimed and
computes in the enclave. It only ever declines. Single-model runs are unchanged by it: the
0.5b masked logits are bit-identical before and after, and the 35B masked run is still
bit-identical to the exact local path. Limit: the calibration file names tensors, not a
model, so "first" is the model the caller loads first; binding a calibration to its weights
is the real fix and is not done.

With the fix:

| prompt | | tok/s | draft accepted / generated | text |
|---|---|---|---|---|
| refrigerator, three paragraphs | speculative | 16.5 | 48 / 138 | diverges from the plain run after 219 characters |
| | plain | 21.6 | - | |
| C linked-list reversal | speculative | 23.2 | 61 / 98 | identical to the plain run |
| | plain | 21.9 | - | |

No verification failure. 19510 of 20480 exchanges carried 4 rows (the verify batches).
What this says and does not:
- The masked path serves the 2..4-row verify batches of a speculative round, and the
  recurrent rollback upstream does at this pin works under it.
- Speculation does not pay in this setup: slower on prose, 6% faster on code. The draft
  model runs unmasked on the enclave CPU and a 4-row masked verify costs about what four
  single rows do here. Nothing was tuned.
- One of two texts differs from the plain run. Greedy speculation is lossless only when a
  4-row step computes what four 1-row steps compute, and the parts the engine does in fp32
  do not promise that; the same was seen without the shielded backend. Whether the masked
  sites contribute was not separated out.
- (superseded by the next section) The wasi-nn host drives MTP drafts, not DFlash2; this
  run used `llama-server`.

### DFlash2 behind the shim's draft verbs (what the hosted app will use)

The wasi-nn host and the guest speak "mtp" verbs (`mtp_round`, `mtp_draft`, the MTP-aware
feed) and reach the engine through `ell_mtp_*` in `wasm/llama-shim/enclave_llama.c`.
DFlash2 now sits behind those same entry points, so neither the host patch nor an app
changes:

- `ENCLAVE_GGML_DFLASH2=<draft.gguf>` makes `ell_mtp_available` true and `ell_mtp_new`
  load the draft model, pair its context with the target (`ctx_other`) and turn on the
  target layer inputs the draft was trained on. It is tried BEFORE the MTP head:
  Qwen4-35B reports `n_layer_nextn = 1`, so "has no head" cannot be the test.
- `ell_mtp_harvest` copies those layer inputs for the rows of the decode just made;
  `ell_mtp_observe` injects rows 0..n-1 at positions pos0..pos0+n-1 (the observed tokens
  are the inputs of the harvested decode, the same pairing the head uses);
  `ell_mtp_draft` decodes the block `[id_last, <mask> x k]`, walks the selector lattice,
  and removes the block from the draft's KV. `p_min` is the selector's softmax.
- Deployment config: `"nnDraftModel": {"volume": "<attached model volume>", "file":
  "<name>.gguf", "gpuLayers": N}` (`wasm/wasm_manager.py`, `_nn_draft_model_env`). The
  path is built from the volume's own mount; a name that leaves the volume, or a link
  that does, is refused (`test/nn-draft-model.test.py`). A model entry in the app config
  then asks for `"draft": "mtp"` as before.

Tested natively with `wasm/ggml-shielded/bench-spec` (the tool that mirrors the host's
round: draft, one verify decode, accept, rewind, harvest, observe folded into the next
draft), Qwen4-35B-A3B Q4_K_M and the q8 DFlash2 draft, k = 3, four prompts of 128 tokens:

| | drafts accepted | tok/s (plain -> speculative) |
|---|---|---|
| shim, V100 | 272 / 717 = 37.9% | 78 -> 98, 90, 133, 96 |
| shim, V100, prefill returning only the last logits row | 272 / 717 = 37.9% | 78 -> 98, 89, 129, 95 |
| shim, CPU (16 threads) | 281 / 696 = 40.4% | 21.5 -> 24.9, 23.0, 33.1, 22.7 |
| the engine's own DFlash2 path (`llama-server` built from this tree, CPU) | 270 / 699 = 38.6% | - |

The shim's drafting is equivalent to the engine's own at this pin (per prompt 0.35 / 0.29 /
0.61 / 0.33 against 0.39 / 0.29 / 0.63 / 0.32). On the CPU a 40-token run is token-identical
to plain decoding, so the round (rewind included) is lossless there; the GPU runs and the
128-token CPU runs part from the plain text after 13-34 tokens, the near-tie flips of a
4-row step against four 1-row steps that `bench-spec` documents.

Found on the way, and open:
- (withdrawn) An earlier version of this note said `llamacpp-cuda-graph-ptr-update.patch`
  made every verify pass re-capture its CUDA graph, 390 ms against 18 ms. That was wrong.
  Traced per graph: in steady state nothing is re-captured, a verify graph replays in
  16.7 ms with the patch on. The slow passes were the FIRST run of a prompt: Qwen4-35B
  reads its per-layer embedding table (the 10.7 GB second GGUF part) on the host for every
  token, and rows not in the page cache come from disk. A prompt in another language:
  first run 139 ms per verify and 90 ms per plain token, second run 17.6 and 12.9, with
  the patch on both times; the three "switch it off and it is fast" runs were simply later
  runs. The patch is fine here and no switch is needed. What IS real is the cold table: a
  deployment has to hold that table in memory (the local launcher notes the same, and
  cannot mlock it), or first tokens are slow.
- (closed) The fork that `llamacpp-qwen4-v100-fast.patch` comes from accepted 49.8% of
  drafts where this tree accepted 38.6%. Cause: which tensor the drafter reads from the
  target. Upstream's qwen4exp graph taps the mean of the residual streams; the fork taps the
  hyper-connection mix the layer's attention consumes, which the draft was trained on and
  ninfer also uses. Switching the fork back (`LLAMA_QWEN4_DFLASH_TAP=mean`) gives 38.4%.
  It is now `wasm/llamacpp-qwen4-dflash-tap.patch`, applied last by the workflow:

  | four prompts, 128 tokens, k = 3 | drafts accepted | tok/s (plain -> speculative) |
  |---|---|---|
  | engine's own path at this pin, CPU, before | 270 / 699 = 38.6% | - |
  | engine's own path at this pin, CPU, with the patch | 299 / 624 = 47.9% | - |
  | shim, CPU, with the patch | 306 / 624 = 49.0% | - |
  | shim, V100, before | 272 / 717 = 37.9% | 78 -> 98, 90, 133, 96 |
  | shim, V100, with the patch | 307 / 621 = 49.4% | 78 -> 115, 101, 161, 107 |

  The target's own output is the same tensor arithmetic as before; only what is extracted
  for the drafter changes.
- Speculation reads MORE of the on-disk embedding table than plain decoding does: every
  rejected draft token is a row, and they differ from run to run. With the table half in
  memory, a run whose drafts hit cold rows had verify passes of 116-170 ms while its plain
  tokens ran at full speed. Same cause as the withdrawn note above; it makes keeping the
  table resident matter more with a draft model than without.
- **Keeping the embedding table in memory** (the cold runs above). The shim takes
  `ENCLAVE_GGML_LAZY_MODE=off|auto|on` and the deployment config `nnLazyMode` sets it
  (`wasm/wasm_manager.py`). Measured with the table evicted from the page cache (858 MiB
  of 10.7 GiB resident), each on a prompt in a language not used before:

  | | plain decode | prefill | verify pass | speculative | load + run | peak RSS |
  |---|---|---|---|---|---|---|
  | default (on demand) | 84.8 ms/tok | 2832 ms | 369.9 ms | 4.3 tok/s | 37 s | 22.4 GiB |
  | `off` (read at load) | 12.8 ms/tok | 212 ms | 18.0 ms | 108.9 tok/s | 47 s | 33.2 GiB |

  "off" costs 10.8 GiB of resident memory and about 10 s of load. It does not raise any
  limit: a deployment that sets it has to have bought the room. Not looked at: what the
  CVM's page cache and the dm-verity model volume do to either number.

  The RAM ledger now charges for it. `_rec_ram_mb` counted a tenant's preloaded weights
  against node RAM only when the tenant had no GPU ("on a GPU node they land in VRAM"),
  which is not true of this table: it stays in host memory in either loading mode. The
  launch plan now reads the GGUF header (`_gguf_host_bytes`, every part of a split family)
  and puts the bytes of an on-demand tensor over llama's 4 GiB threshold into a GPU
  tenant's `nnResidentMb`: 10.73 GiB for Qwen4-35B Q4_K_M, 20.27 GiB for its Q8_0 file, 0
  for the 27B and 0.8B models. It is charged in BOTH modes, by the ledger's own rule that
  page cache a tenant needs resident is not free capacity. Limits of this: the tensor list
  is one name (`per_layer_token_embd.weight`), not read from the engine; the VRAM budget
  still counts the whole file, table included, so such a model is charged the table twice
  (once in each ledger) - conservative, not corrected; and `test/nn-host-tensor-ram.test.py`
  and `test/nn-draft-model.test.py` are not run by any workflow yet.
- Not run: the wasmtime host itself with this shim (no tarball exists), a prompt longer
  than one micro-batch through the host's chunked feed, more than one sequence, vision
  rows, and DFlash2 through the shim together with the shielded backend (the two were
  tested separately).
- Nothing ran in a CVM, on fleet cards, or against a production worker.

## The toolchain workflow at the new pin

First dispatch, 2026-12-16, run 49927394326 on this branch, tag
`enclave-llamacpp-62e9a6c5-qwen4-c1`: on the real runner (ubuntu-22.04, CUDA 12.4) the seven
patches applied with every guard passing, the engine built for sm_86 and sm_90, the shim
compiled with its exports, and the parallel-copy check passed. It then failed building
stable-diffusion.cpp: sd.cpp at `SD_COMMIT` calls `ggml_mul_mat_set_prec` and
`ggml_flash_attn_ext_set_prec`, which this ggml folded into `ggml_prec_set_acc` (the same
`op_params` slots). Nothing was packaged or uploaded.

Fix: the sd.cpp build renames the two calls at compile time (`SD_GGML_COMPAT` in the
workflow), with a guard that the target function exists. Reproduced locally: sd.cpp at its
pin builds against this ggml with those two defines and nothing else, and the sd shim
compiles and links. sd.cpp itself is not bumped. NOT checked: that an image model still
generates correctly through this build.

Second dispatch, run 49935595856 (the workflow's run number 2 in this repository: these
two are the only times it has run here), at commit `2abb2da32`: every step passed and the
tarball is published as a PRERELEASE:

    ELL_URL=https://github.com/EnclaveHost/enclave/releases/download/enclave-llamacpp-62e9a6c5-qwen4-c1/enclave-llamacpp-62e9a6c5-qwen4-c1.tgz
    ELL_SHA256=dfaabdf78c1351eb45ace1c363bc5ba9a6eba0a0809973e45f4186dd9a7b2f82

`Dockerfile.wasmtime` is NOT changed to it: pasting those two lines is the step that makes
the image build use this engine, and nothing downstream of the tarball (wasmtime with
`wasmtime-nn-ggml.patch`, the manager image, an app, a CVM) has been run against it. The
changes pushed after `2abb2da32` on this branch are notes only.

Also seen while dispatching: the tarball `Dockerfile.wasmtime` pins
(`enclave-llamacpp-ddd4ec14-extra-bufts-20260914`) is not a release of this repository any
more - the download URL answers 404, and the repository's releases are five `cli-v*`
prereleases. The `enclave-llamacpp-*` git tags are still there. Where the deployed engine
tarballs live now was not looked into.

## Through the wasm host: eyesoff-ai serving Qwen4-35B with DFlash2 drafts (2026-12-17)

The first run of anything downstream of the tarball. wasmtime `ac0772970` with the 17
patches of `Dockerfile.wasmtime` in its order (wasmparser 0.254.0 vendored and relaxed as
there, crate hash matching), built NATIVELY with
`cargo build --release --features "wasi-nn,wasmtime-wasi-nn/ggml,wasmtime-wasi-nn/sdcpp"`
(stable rustc, not the image's 1.97) against the published tarball
(`ELL_LIB_LOCATION` = its `lib/`, hash verified). Not the Docker build: its other two pinned
downloads, the ONNX runtime and ffmpeg tarballs, answer 404 from this repository's
releases like the old engine tarball, so `Dockerfile.wasmtime` cannot run as written, and
the onnx-cuda and nvenc features were left out. The guest is `eyesoff-ai` from
enclave-apps branch `eyesoff/local-35b-port`, `wasm32-wasip2`, its pinned nightly.

One substitution, because the test card is a V100: the tarball's `libggml-cuda.so` is
sm_86 + sm_90 only, so `ENCLAVE_GGML_BACKEND_DIR` held the tarball's `libggml-cpu.so` and
the `libggml-cuda.so` built locally from the SAME patched tree for sm_70 (same soname, it
binds to the tarball's `libggml-base.so.1`). Everything else - libllama, the shim, mtmd -
is the tarball's. The fleet's own CUDA module has therefore not executed anything yet.

Command (its own systemd user unit, loopback):

    wasmtime serve -Scli -Shttp -Snn --addr 127.0.0.1:8481 \
      -S nn-graph=ggml::<stage dir holding only links to the two GGUF parts> \
      --dir <the model volume>::/models/qwen4-35b-a3b-gguf \
      --env ENCLAVE_MODELS=qwen4-35b-a3b-gguf --env ENCLAVE_NN_PRELOADS=qwen4-35b-a3b-gguf \
      --env ENCLAVE_VRAM_BYTES=33285996544 --env ENCLAVE_GGML_N_CTX=8192 \
      --env ENCLAVE_GGML_MAX_SESSIONS=4 --env ENCLAVE_GGML_POOLED=1 \
      --env ENCLAVE_CONFIG='{"model_volume":"qwen4-35b-a3b-gguf","backend":"ggml","name":"qwen4-35b-a3b",
        "template":"chatml","n_layers":40,"kv_layers":10,"n_kv_heads":2,"head_dim":256,"vocab":248320,
        "eos":[248046,248044],"tokenizer":"host","host_bytes":11520258048,"draft":"mtp","draft_tokens":3}' \
      eyesoff_ai.wasm
    # host process env: ENCLAVE_GGML_BACKEND_DIR, ENCLAVE_GGML_N_GPU_LAYERS=-1,
    # ENCLAVE_GGML_MAX_SESSIONS=4, ENCLAVE_GGML_N_CTX=8192, ENCLAVE_GGML_N_RS_SEQ=3,
    # ENCLAVE_GGML_LAZY_MODE=off, ENCLAVE_GGML_DFLASH2=<draft.gguf>, ENCLAVE_GGML_DFLASH2_NGL=99

Result: `GET /models` lists the model as preloaded and fitting, `GET /warmup` loads it on
the card (42/42 layers, 24.5 GB of VRAM, 12.3 GiB resident in the host process with the
table read at load), and `POST /chat` answers. With `"draft":"mtp"` the guest reports
"speculative decode via the model's MTP head" and the done frame carries `mtp_round`
verbs, `rewind`, and `draft_accepted` / `draft_tokens`: the DFlash2 draft model is doing
the drafting behind those verbs, with no change to the host patch. Four prompts, 128
tokens, greedy, each run twice:

| prompt | plain tok/s | drafting tok/s | drafts accepted | drafting tok/s at the true 31 GiB budget |
|---|---|---|---|---|
| C linked-list reversal | 78.1, 78.7 | 136.2, 136.0 | 81 / 123 | 126.4, 135.9 |
| refrigerator | 78.6, 78.7 | 106.0, 107.7 | 66 / 140 | 106.3, 107.7 |
| Python LRU cache | 78.5, 78.8 | 122.0, 121.6 | 75 / 134 | 121.9, 122.3 |
| French Revolution | 78.6, 78.6 | 117.1, 121.7 | 74 / 130 | 121.8, 121.2 |

296 of 527 drafts accepted (56%), 106-136 tok/s against 78.5 plain. Texts begin
identically with and without drafting (compared on their first 60 characters only). No
error in the host log in either mode.

What it took, each a thing a deployment has to get right:
- **The guest's fit check refused the model** on a 31 GiB budget: it charges the whole
  32.8 GiB file to the card, table included ("cannot fit in the server's 31.0 GB of GPU
  memory"). enclave-apps `9f51a32` adds `host_bytes` to a model entry and takes it off when
  the budget is card memory (tested; the last column above is with it). The first two
  result columns were measured with the budget overstated to 45 GiB instead. This is the
  same double count the manager's VRAM budget still has.
- `ENCLAVE_GGML_N_GPU_LAYERS` must be set for a preloaded model to be offloaded at all:
  preloads arrive as CPU targets, and unset the model loaded entirely on the CPU while the
  app reported "gpu".
- The drafting rig opens a scratch session: `ENCLAVE_GGML_MAX_SESSIONS` >= 2, or the guest
  says "MTP drafting unavailable (... all 1 inference session slot(s) are in use)" and
  decodes plainly, with nothing but a status line to show for it.
- With `ENCLAVE_GGML_N_RS_SEQ` 3 the guest's depth guard wants `ENCLAVE_GGML_N_CTX` <=
  131072 in ITS environment (the manager forwards `nnCtx`); unset, it refuses MTP.
- `-Scli -Shttp` on `wasmtime serve`, as the manager passes; the two-flag recipe in
  `fetch-vision-model.sh` no longer starts this guest.
- The guest's `/models` mount must be the real volume; the host's `nn-graph` directory is
  the stage of links. A guest cannot follow links out of its preopen (an empty model list).
- The draft GGUF must not sit in the directory the host loads the target from.

Not covered by this run: the manager (`wasm_manager.py`) launching any of it - the new
`nnDraftModel` / `nnLazyMode` keys and the RAM term were exercised by their tests only;
the fleet CUDA module; the Docker image; a CVM; the shielded backend under the host;
prompts longer than a micro-batch; more than one chat at a time; vision; the app's tools.
The answers open with a `<think>` block although the entry does not declare thinking:
the entry used the generic `chatml` template, and what Qwen4's own template should be in
this app was not worked out.

## Enclave Shield for Qwen4-35B inside eyesoff-ai (2026-12-17)

`eyesoff-ai` under the patched wasmtime (the build of the previous section), with the engine
configured the way `wasm_manager.py`'s `_shielded_tenant_env` configures a Shield tenant:
no local card (`CUDA_VISIBLE_DEVICES=`), `ENCLAVE_GGML_N_GPU_LAYERS=0`, the shielded backend
through `GGML_BACKEND_PATH`, `ENCLAVE_GGML_EXTRA_BUFTS=0`, a worker address, a calibration
file and a reservation. `libggml-shielded.so` built from this branch against the published
tarball; the worker a scratch `shielded/worker-cuda` build from this branch on a V100
(loopback TCP, its own port). Model: Qwen4-35B-A3B Q4_K_M (its dense matrices are Q8_0)
with the 353-site calibration; experts stay in the enclave (`SHIELDED_EXPERT_OFFLOAD`
unset). The launcher is `wasm/qwen4-35b-host/run-shield-host.sh`.

Result: the app answers through the masked path. 243 weights registered with the worker,
no verification failure in any run. Four prompts, 128 tokens, greedy, through
`POST /v1/chat/completions`:

| | tok/s | drafts accepted | exchanges by rows |
|---|---|---|---|
| Shield, no drafting | 21.3, 13.7, 20.7, 16.1 | - | all 1-row |
| Shield + DFlash2 drafting (draft model on the enclave CPU, k = 3) | 24.5, 20.4, 20.3, 24.7 | 300 / 494 = 61% | 32851 of 49152 carried 4 rows |

With drafting the draft model's two same-named tensors were declined by the backend as
designed ("a second tensor of this name ... stays in the enclave"). This is the first time
DFlash2 through the shim and the shielded backend ran together.

Exactness for the file the app used: with the tarball's engine, `shielded-run` on the
Q4_K_M model gives bit-identical logits with the worker and with
`SHIELDED_LOCAL_EXACT=1` and no worker (12 tokens; 47.8 against 786 ms per token).

The two calibration files are now where the manager looks for them, named by model volume:
`metal/shielded-overlay/calib/qwen4-35b-a3b-gguf.calib` (Q4_K_M, 353 sites) and
`qwen4-35b-a3b-q8-gguf.calib` (Q8_0, 404 sites). They were produced on 2026-12-15 by the
candidate `shielded-calib` of this branch; each has now passed the bit-identity check above
(the Q8_0 one over 16 tokens).

What this does not show:
- Speed. 14-25 tok/s is an untuned loopback run with the engine's portable CPU build doing
  everything that is not a dense matmul (the experts, the recurrent layers, the draft
  model). The plain figures also vary a lot between prompts (13.7 to 21.3); not explained.
- A production worker, the shared-memory ring, vsock, pads from a bank, a CVM.
- The manager launching it: `_shielded_tenant_env` was mirrored by hand in the launcher.
- Expert offload from inside the app, more than one chat at a time, long prompts.
- Texts with and without drafting part after 100-300 characters, as in every other
  4-row-against-1-row comparison here.
- The app still uses the generic `chatml` template for this model (answers open with a
  think block).

## Not checked

- stable-diffusion.cpp at its pin generating an image through this ggml (it builds; see above)
- wasmtime with `wasm/wasmtime-nn-ggml.patch` against this tarball; no app was served
- any speed number: the fleet's sm_86 / sm_90 cards, the SNP guests, the 27B. Byte
  identity claims in the patch headers were made at `ddd4ec1` and are not re-proven
- the Windows engine (`windows/enclave-engine`) and the patches no workflow applies
  (`llamacpp-gdn-*`, `llamacpp-conv-inplace`, `llamacpp-kv-*`, ...): all still at `ddd4ec1`
- `bench-batch` (wasm/ggml-shielded) fails on Qwen4-35B at this pin: it replays
  positions the model's position check now refuses

## Shield speed for Qwen4-35B: where the time goes, and the pad bank (2026-12-16)

Scratch worker on one V100 (loopback TCP), Q4_K_M with the 353-site calibration, experts in
the enclave, tarball engine, 8 compute threads, EPYC 9115 (16 cores). `shielded-run`, 64
tokens, one row per step; each run in its own unit with a hard memory limit. The run's own
memory peaks at 9.5 GiB (the model file's page cache is not counted; 8 GiB is not enough to
load it).

| setting | decode |
|---|---|
| as before (16 refill threads minting live) | 42.5 - 43.8 ms/tok |
| 16 or 4 compute threads | 49.0, 52.6 ms/tok |
| shm ring; ring + overlap verify + split cols | 43.3, 43.6 ms/tok |
| `OMP_WAIT_POLICY=active`; `GOMP_SPINCOUNT=infinite`; `passive`; `OMP_PROC_BIND=close` | 42.0, 43.4, 60.8, 88.7 ms/tok |
| 2 refill threads, no bank | 43.8 ms/tok, 856 pads missed |
| pad bank, defaults (half the refill threads keep minting while busy) | 63.7 ms/tok |
| pad bank, `SHIELDED_PAD_SPILL_BUSY_THREADS=0`, `SHIELDED_REFILL_THREADS=2`, `OMP_WAIT_POLICY=active` | 37.7 ms/tok, 0 missed |
| the same with 12 or 16 compute threads | 39.0, 37.9 ms/tok |

The pad bank is `SHIELDED_PAD_SPILL=fd:N` on a 64 GiB sparse file on NVMe
(`SHIELDED_PAD_SPILL_PARTS=1`); 45 GiB of pads were written in a 60 s idle (11397 pads per
group over 243 groups). `shielded-run` gained `SHIELDED_RUN_IDLE_MS` (a pause between
prefill and decode) so a one-shot run can fill it.

Where a decode step goes (profile counters and a gdb stack sampler over 160 tokens):
about 1/3 in the masked exchanges (192 a token, ~57 us each, almost all of it waiting on
the worker), about 2/3 on the enclave's CPU. Of the CPU part roughly 60% is the experts
(K-quant kernels, 1.0 GMAC a token against 1.67 GMAC offloaded) and the rest the recurrent
state, norms and the hc operations; the graph is cut into 486 pieces a step. No exchange
ever waited for a pad, so the bank's gain is the cores it gives back, not shorter waits.

In the app (eyesoff-ai under the wasm host, DFlash2 drafts k = 3, four prompts of 128
tokens, same text in both runs, 0 verification failures):

| setting | decode |
|---|---|
| live minting | 26.2, 21.8, 21.1, 25.7 tok/s |
| pad bank on NVMe, settings of the last table row | 30.0, 24.5, 24.7, 29.3 tok/s |

Not done, and the larger levers left:
- Experts cannot be offloaded from this file: the backend takes Q8_0 expert tensors only
  and Q4_K_M carries them as Q4_K/Q5_K/Q6_K/IQ4_XS. With the Q8_0 file they can
  (`SHIELDED_EXPERT_OFFLOAD=1`, which shows the worker each token's expert routing), but
  40 layers of Q8_0 experts are about 32 GB on the cards. A comparison on 2026-12-16 was
  stopped before it finished because the Q8 file plus the worker took the host to 121 GiB;
  it has no result.
- `ENCLAVE_GGML_LAZY_MODE=off` matters more than any row above when the per-layer table is
  not in the page cache (122 - 173 ms/tok cold in these runs, more than half of it in
  `madvise` under `llama_prefetch_rows`).

### Later the same day: transport in the app, and expert offload from the Q4_K_M file

App runs as above (DFlash2 drafts, four prompts of 128 tokens, text identical in every row):

| setting | decode |
|---|---|
| live minting, loopback TCP | 26.2, 21.8, 21.1, 25.7 tok/s |
| + pad bank on NVMe | 30.0, 24.5, 24.7, 29.3 tok/s |
| + shm ring (`SHIELDED_SHM`, `SHIELDED_SHM_RING=-1`, `SHIELDED_OVERLAP_VERIFY=1`) | 33.5, 26.1, 26.7, 31.2 tok/s |

With drafts the exchanges are the larger part: 49152 exchanges (two thirds of them 4 rows
wide), link 4444 ms of 6448 ms `graph_compute` over TCP; the ring takes the wire time from
3198 to 1849 ms. Left per exchange: about 37 us wire, 8 us mask, 8 us unmask, 5 us rhs,
11 us post. The config's `draft_tokens` (3, 5, 7) changes nothing for DFlash2: the draft
counts are identical, so the value does not reach that path.

Expert offload from Q4_K_M: the expert branch of `sh_register` now takes any source the
dense path converts (it required Q8_0), so k-quant experts are re-encoded row by row like
k-quant dense weights. `shielded-run` gained `SHIELDED_RUN_NO_REPACK=1`. Run with
`SHIELDED_EXPERT_OFFLOAD=1 SHIELDED_EXPERT_BATCH=1 SHIELDED_MIN_MACS=1000000` (an expert
matrix is 1.05 M MACs, under the default 2 M floor) and the expert sites of the Q8_0
calibration appended to the Q4_K_M one (a stand-in: those sites were measured on the Q8_0
file). Experts of layers 0-8 on the card (9.5 GB), the rest named in
`SHIELDED_LOCAL_SITES`, 64 tokens, two alternating runs each, table warmed before each:

| | decode |
|---|---|
| experts in the enclave | 44.0, 46.3 ms/tok |
| experts of 9 layers offloaded | 49.2, 51.8 ms/tok |

0 verification failures; the text departs from the in-enclave run after about 340
characters (the re-encoding is not bit-exact to the k-quant). So offloading experts costs
about 0.6 ms a layer more than computing them, as it did with the Q8_0 file: three paired
exchanges a layer cost more than eight small k-quant products. Not worth its routing leak
as it stands.

Defect seen on the way: an expert tensor that is claimed but does not fit the reservation
is computed through `sh_cpu_mul_mat_id` (a one-node CPU graph per call), which is far
slower than leaving the node to the CPU backend (195 ms/tok with 30 layers in that state).
Until the claim is declined at scheduling, over-budget expert layers must be named in
`SHIELDED_LOCAL_SITES`.

Measurement note: any run after the page cache lost the per-layer table reads 2 - 4x slow
(94.9 ms/tok once for a 50 ms/tok setting); `cat` the second GGUF part first.

### Per-pair expert exchange, and what a decode step is made of (2026-12-16, evening)

Timing build of ggml-cpu (scratch, not committed) gives CPU time per operation. One row a
step, Q4_K_M, experts in the enclave, 8 threads: 23 ms of CPU a step = experts
(`MUL_MAT_ID`, 120 nodes) 11.0, local `MUL_MAT` (138 nodes under the MAC floor) 3.9,
`GATED_DELTA_NET` 1.7, `CPY` 1.4, the two hc operations 1.3, everything else about 3.6.
In the app with DFlash2 (about 4 rows a step, 126 steps): 72.6 ms of CPU and about 13 ms
of link a step. By weight: `ffn_down_exps` 10.5, `ffn_gate_exps` 7.3, `ffn_up_exps` 7.2,
the draft model 8.6 (its `output.weight` alone 4.2; it is not offloaded at all), the three
`*_shexp` 2.8, `ffn_gate_inp` 1.2, attention k/v 0.6; non-matmul operations about 16.

Changes:
- worker: `GemmTab::xo` gives each node of a launch its own activation row; the paired
  FIELD_GEMM takes up to 64 (node, row) pairs, a node may repeat, computes exactly those
  products (it computed n x n and returned the diagonal) and writes them into the mapped
  reply. `GEMM_TAB_NODES` 8 -> 32. Dense exchange time unchanged in the same run.
- link: `sh_link_gemm_paired` takes up to 64 pairs, groups may repeat (a pad each).
- backend: `SHIELDED_EXPERT_BATCH=2` sends every (expert, row) pair of a `MUL_MAT_ID`
  node in one exchange for any step of up to 64 pairs (mode 1 was one token only, so a
  draft step fell to one exchange per expert). Counters under `SHIELDED_PROFILE=1`.

Measured: one row, 9 layers of experts offloaded: 146 -> 113 us an expert node (link
111 -> 78), same text as the old paired form, 0 verification failures; the CPU does the
same node in 92 - 103 us. Draft steps (27 pairs a node on average): 268 - 283 us a node,
link 184 - 201; the CPU takes about 250 us for the same node at 12 threads.

Why the app is still slower with experts offloaded (12 of 40 layers; 4.5 - 19 tok/s
against 27 - 33): not the exchanges. Each offloaded expert is its own pad group (6467
groups with 12 layers), and every pad costs the enclave the same product the worker does
(u = W.r). The refill threads minting and importing those pads share the cores with the
28 layers of experts still computed there; the remaining CPU experts were measured at up
to 10 ms a node in that state. The pad bank filled in 134 s (8.87 M pads, about 89 GMAC/s
on 7 threads); a prompt of 128 tokens imported about 100 k pads.

What follows: partial expert offload is the worst case; the design only pays when no
model product is left on the CPU and the cores mint. At about 12.7 GMAC/s a thread, 16
threads mint about 200 GMAC/s, and a fully offloaded row needs about 2.7 GMAC of pads,
so about 75 rows/s sustained, more in bursts from the bank. Not measurable on this box
today: 40 layers of int8 experts are 32 GB on the cards (one 30 GB card is free here), the
enclave keeps the same 32 GB to mint from, and the worker holds a host copy as well.

### Dense 27B against the MoE 35B, both masked, on this engine (2026-12-16, night)

The speeds recorded for the shielded 27B elsewhere in the repo were taken on older engines,
so both models were run again here: same engine (tarball `c1` plus the shim fix below),
same scratch worker on one V100, shm ring, 8 compute and 8 refill threads, pads minted in an
idle pause before the timed decode, `shielded-run`, 64 tokens, one row a step.

| model | on the card | decode |
|---|---|---|
| Qwen3.8-27B Q8_0, 262-site calibration, everything offloaded (0 local nodes) | 26.2 GB | 124.0, 73.7 ms/tok (8.1, 13.6 tok/s) |
| Qwen4-35B-A3B Q4_K_M, 353-site calibration, experts in the enclave | 2.2 GB | 37.3, 36.4 ms/tok (26.8, 27.5 tok/s) |

0 verification failures and 0 missed pads in all four. Not comparable with the app figures
above (no drafts here).

What else these runs showed:
- **Regression in the shim at this pin, fixed here:** `ell_mtp_bind` looked up
  `llama_set_embeddings_nextn` and `llama_get_embeddings_nextn_ith` by their C++ mangled
  names; 62e9a6c exports them with C linkage, so `ell_mtp_new` returned NULL for every model
  with an MTP head (seen on the 27B and on qwen3.5-0.8b, with and without Shield). The C
  names are tried first now. The published tarball `c1` predates this.
- `qwen3.8-27b-mtp-gguf.calib` (the Q6_K_XL file, 193 sites) has no site for `ffn_gate` and
  `ffn_up`, which that file stores as Q6_K: they stay on the CPU (14.3 GB on the card) and
  the model decodes at 3 tok/s plain. The Q8_0 file with its own calibration is the one to
  measure.
- Pads decide the sustained rate. A 27B row needs about 26 GMAC of pad, a 35B row about
  1.7 (2.7 with experts offloaded); this CPU mints about 89 GMAC/s on 7 threads. A
  128-token `bench-spec` run of the 27B outran its pads and fell to 2.5 tok/s plain,
  4.4 with MTP drafts; the 35B in the same tool held 16 plain, 25 - 41 with drafts.
- `bench-spec` timed the weight registration and link start as decode: through the shim
  they happen on the first decode steps, not in the prefill (profile of the timed window:
  44% in `sh_plan > sh_register`, 46% in `sh_link_start`; about 40 s once for the 27B). That
  is where its 1.1 - 2.5 tok/s for the 27B and 10 - 16 for the 35B came from. `BENCH_WARM=n`
  now leaves the first n plain tokens and n rounds untimed and puts the idle pause after
  them.

With `BENCH_WARM=4`, ring pads minted in the pause (no bank), 8 + 8 threads, K = 3, about
48 timed tokens, two prompts:

| model | plain | with drafts | tokens a round | draft / verify a round |
|---|---|---|---|---|
| Qwen3.8-27B Q8_0, MTP head | 12.0, 13.8 tok/s | 14.5, 11.7 tok/s | 3.15, 3.00 | 53 - 73 ms / 149 - 176 ms |
| Qwen4-35B-A3B Q4_K_M, DFlash2 | 26.6, 26.3 tok/s | 21.9, 18.4 tok/s | 2.17, 1.92 | 13 - 14 ms / 85 - 87 ms |

The plain figures agree with `shielded-run` (13.6 and 27). The 27B text is identical to its
plain run in both prompts. The 27B runs report 275 - 282 missed pads over the whole process;
whether any fell in the timed rounds was not separated. The 35B's with-drafts figures here
are below the app's (26 - 36 tok/s over 128 tokens with the bank and 12 threads): acceptance
in this short window was 31 - 39% against about 60 - 70% there.

### Where the 35B's masked speed stops (2026-12-17)

App, pad bank on NVMe, shm ring, 12 compute threads, experts in the enclave, four prompts of
128 tokens. The launcher had `ENCLAVE_GGML_N_RS_SEQ=3`, which caps every draft at 3 tokens
whatever `draft_tokens` says (that is why 5 and 7 changed nothing earlier); it now follows
`draft_tokens`.

| drafts | decode |
|---|---|
| none (rewind depth refused, k = 6 or 8) | 25 - 30 tok/s, steady 30 |
| k = 3, p_min 0.4 | 38.1, 28.0, 29.2, 34.9 tok/s |
| k = 4, p_min 0.4 | 36.8, 28.6, 24.7, 33.1 tok/s |

So plain decode is 33 ms a token in the app and drafting adds under 10%. With k of 6 and 8
the context does not grant the rewind depth and the app decodes plainly.

Experts on the card at scale: 30 of 40 layers (27.6 GB, 23 k pad groups, bank filled in the
idle, `SHIELDED_POOL_DEPTH=8`, app peak 31 GB): 21.1 - 24.6 tok/s, 288 us an expert node
(link 208), 0 fallbacks, 160 - 185 k pads imported a prompt. A profile of the timed draft
rounds with 10 layers offloaded: the paired exchanges 11.5% of a step (a third of that
minting missed pads), the CPU experts of the other 30 layers about 33%, dense exchanges
24%, `descale` and `outlier_add` 6.4%. A layer costs about the same either way.
`SHIELDED_EXPERT_BATCH=2` now also splits a prefill batch into 64-pair exchanges.

Why it stops near here, from the measurements above:
- A plain step is about 23 ms of enclave CPU (experts 11, small products 4, the rest 8) and
  10 - 13 ms in 192 exchanges that cannot be merged (each waits on the previous one's
  result, and the field range does not allow chaining two products on the worker).
- The experts are memory-bound, not arithmetic-bound: a 4-row step reads about 2.4 GB of
  expert weights in about 30 ms. Offloading them needs a pad per (expert, row), and a pad
  costs the enclave the same product in three planes, so the work moves to idle time
  rather than away; per pair the exchange costs about 10.7 us against 9.6 us on the CPU.
- A draft step's extra rows therefore cost about 19 ms each, which is why drafting buys
  under 10% here against 2.5x on an unmasked card.
- 80 tok/s is 12.5 ms a token. With 2.9 tokens a step that is a 36 ms step: 13 ms of
  exchanges plus about 6 ms a row for everything else. Today a row is about 19 ms.

### Production pad profile, step width, and the pair path (2026-12-17, later)

The scratch runs above left the production guest's Shield profile (`isolation/m2/dominit.c`,
`shield_large`) at defaults. With it (`SHIELDED_MAX_M=64 POOL_DEPTH=128 REFILL_BATCH=64
REFILL_VECTOR_CRT=1 MASK_CHACHA16=1 REFILL_UNIT=32 REFILL_COST_PRIORITY=1 SPLIT_COLS=1`, the
OpenMP affinity preload, compute on 8 pinned cores, refill on the rest), `shielded-run`,
64 tokens, one V100:

| model | decode |
|---|---|
| Qwen3.8-27B Q8_0 | 63.2, 67.3 ms/tok (15.8, 14.9 tok/s); was 73.7 - 124 |
| Qwen4-35B-A3B Q4_K_M | 37.6 - 39.1 ms/tok (25.6 - 26.6 tok/s); unchanged |

The 27B waits on the card for 37 of its 65 ms a token (26 GMAC a row in three planes on one
V100); production runs it on two. The 35B's link is about 9 ms a token and the rest is CPU.

`bench-batch` (now with `BENCH_IDLE_MS`, `BENCH_NO_REPACK`, `BENCH_NO_MMAP`, and continuing
after the recorded tokens when a recurrent model refuses the rewind) gives the cost of an
m-row step with pads minted first, 12 threads, experts in the enclave and repacked:

| m | step (median) | rows/s |
|---|---|---|
| 1 | 31.5 ms | 31.8 |
| 4 | 69.4 ms | 57.6 |
| 8 | 117.7 ms | 68.0 |
| 16 | 267 ms | 59.8 |
| 32 | 443 ms | 72.3 |

About 19 ms fixed and 12 - 13 ms a row. CPU by operation over such a run: experts 52.6%,
other `MUL_MAT` 13.7% (the `*_shexp` and `ffn_gate_inp` products most of it),
`GATED_DELTA_NET` 5.9%, `UNARY` 4.5%, `CPY` 3.9%, the hc pair 6.2%, `RMS_NORM` 2.5%.
Without the repack (`ENCLAVE_GGML_EXTRA_BUFTS=0`, what the manager sets for a shielded
tenant) a 4-row step is 88 ms, not 69; in the app with DFlash2 the repack made no visible
difference (28.9 - 33.5 tok/s, and 29.5 - 35.7 with the production pad profile). Loading
without mmap (anonymous memory, THP is `always` here) changes nothing: 70.3 ms either way.

Pair path changes: `sh_link_gemm_paired` masks and checks its pairs across the field
helpers (`SHIELDED_FIELD_THREADS`), the backend encodes and descales them the same way, and
an exchange carries up to 256 pairs (worker `PAIR_MAX`, link `SH_PAIR_MAX`). Phase counters
(`[shielded] paired:` under `SHIELDED_PROFILE=1`): at 4 rows an exchange is about 8 us of
pad take, 12 us mask, 72 - 86 us wire, 18 us check; link 288 -> 167 us a node. The wire
part is the upload: each pair carries its own 6 KB masked copy of the activation, because
each expert has its own pad. With the pad bank filled first, 10 expert layers offloaded
against none, 8 rows: 134.9 ms against 117.0 ms a step. Offloading experts loses at every
width measured.

### Wide steps with the pad bank filled first: aggregate rows/s (2026-12-17, evening)

`bench-batch`, 35B Q4_K_M, experts in the enclave and repacked, production pad profile,
`SHIELDED_POOL_DEPTH=128`, NVMe pad bank filled in the idle pause and
`SHIELDED_PAD_SPILL_BUSY_THREADS=0` (no minting during the steps), scratch worker limited to
6.6 GB on GPU 0 beside the app's own GPU server. These are rows a second summed over the
rows of one step (many streams batched, or a verify pass), not one stream's tok/s.

| m | threads | step (median, 6 steps) | rows/s | machine |
|---|---|---|---|---|
| 32 | 12 | 358.9 ms | 89.2 | before the app's masked server existed |
| 64 | 16 | 810.7 ms | 79.0 | same |
| 32 | 12 | 461.9 ms, 471.6 ms | 69.3, 67.8 | shared: a masked llama-server at ~890% CPU |
| 32 | 12, no bank (earlier table) | 442.5 ms | 72.3 | not shared |

0 missed pads in every row. The 89.2 is one run and could not be repeated: by the time of
the repeats another masked server was using about nine cores. A 16-thread run at m = 32
taken while that server answered a chat read 14.9 rows/s and is discarded. What the rows
support: with pads banked and no minting during the steps, the batch costs about 11 ms a
row on 12 free cores against about 14 with live minting. A single stream is unchanged
(28 - 38 tok/s in the app).

The CPU expert kernel (`ggml_compute_forward_mul_mat_id`) already groups a step's rows by
expert and passes over each chosen expert's weights once, so there is no traffic to save
by regrouping; raw read bandwidth here is 108 - 118 GB/s at 12 - 16 threads (86 at 8) and
the experts of a 4-row step read about 75 GB/s.

### 64 rows a step: about 90 rows/s in aggregate, reproduced (2026-12-17)

`bench-batch`, Qwen4-35B-A3B Q4_K_M, experts in the enclave (repacked), 12 compute threads,
8 refill threads, pad bank on NVMe filled in a 100 s idle and no minting during the steps
(`SHIELDED_PAD_SPILL_BUSY_THREADS=0`), `SHIELDED_POOL_DEPTH=128`, shm ring, scratch worker
with 6 GB on a V100 that also holds the app's unmasked server. Five timed steps of 64 rows:

| run | step (median) | rows/s | missed pads |
|---|---|---|---|
| 1 (earlier) | 723.1 ms | 88.5 | 0 |
| 2 | 713.4 ms | 89.7 | 0 |
| 3 | 701.8 ms | 91.2 | 0 |
| 4 | 708.4 ms | 90.3 | 0 |

This is total throughput over the 64 rows of a step (64 concurrent streams, or wide verify
passes), about 11 ms a row; each stream advances one token every 0.7 s, 1.4 tok/s. It is
not a single-stream figure: that is 27 - 38 tok/s. At 32 rows a step the same setup gave
59 - 69 rows/s in four runs and 89.2 once, so 32 rows is not a reliable 80. It lasts as
long as the bank does (a 35B row takes about 1.7 GMAC of pad; the bank refills at about
89 GMAC/s on 7 threads when idle).

## Shield off switch (2026-12-17, candidate)

`SHIELDED_BYPASS_FILE=<path>` (or `ggml_backend_shielded_set_bypass`): while the path exists the backend offloads
nothing and computes every claimed matmul, experts included, on the CPU backend from the enclave's own weights. It
is read once per graph, so it flips between requests with no reload, and it is refused under a weight verifier.
Measured in the `enclave run --shield` guest (16 vCPU, 35B Q4, experts of 29/40 layers on the V100), 160 tokens of
the same prompt, wall time including prefill: on 14.3 s with a filled pad bank, off 21.8 s with the card at 0 %.

## Shield off on the Volta fast path (2026-12-17, candidate)

`enclave run --shield-plain-gpu` first ran its host engine on this pin's stock libraries: 134 tok/s through the guest
(Qwen4-35B Q4_K_M, DFlash2 drafts, PG500-216, four prompts x 128 tokens, greedy), against ~195 for the engine fork's
llama-server the app used before it moved into a VM. The difference was the fork's one commit on top of 62e9a6c
("cuda: Volta fast path for Qwen4-35B-A3B with DFlash2 drafts", llama-src-new 5b1fa3f). It cherry-picks cleanly onto
this pin's patch series; built shared with `GGML_BACKEND_DL=ON GGML_NATIVE=OFF CMAKE_CUDA_ARCHITECTURES=70-real` (and
`-I` to an nvml.h: ggml-cuda.cu includes it) and the shim linked against it, the same app through the guest does:

| host engine | mean tok/s | range | prefill (167-token prompt) |
|---|---|---|---|
| stock libraries | 134.0 | 118 - 154 | 440 ms |
| app + engine in one host process, stock (the old layout) | 140.7 | 130 - 153 | - |
| Volta fast path, its switches on (runtime `engine.env`) | 183.7 | 158 - 220 | 160 ms |

The shim's DFlash2 draft now also takes the fork's cumulative confidence cut (LLAMA_SPEC_PMIN_CUM, LLAMA_SPEC_PMIN_LO).
The guest-to-host hop itself costs little: the app on the host against the same remote engine measured 138.7.

The commit is now `wasm/llamacpp-qwen4-v100-fast.patch` (rebased onto this pin; checked to apply on the tree the
toolchain workflow produces), applied last by the workflow, which also builds SASS for sm_70. The release build keeps
`GGML_CUDA_FORCE_CUBLAS=ON`; the numbers above are from a build without it, and the Volta kernels are decode-path
(matrix-vector) kernels that do not go through MMQ, but prefill on a V100 under the release flags is unmeasured.

Two more things it took to see these numbers in the app:

- The model's per-layer embedding table (11.5 GB, read on the host for every token) was mapped from a volume on a USB
  disk. Under the plain engine's memory cap its pages were evicted and read again while generating (audible, and slow).
  `ENCLAVE_GGML_LOAD_MODE=none` (shim) reads the weights into anonymous memory; the launcher sets it with
  `MemoryLow=16G`. Afterwards 0 MB were read from the disk over a benchmark run.
- The UI sends no sampling parameters, so it gets the model's default temperature 0.7 / top_p 0.9. Drafts are then
  accepted less often (64-67% against 76% greedy): the UI's own `/chat` request measured 155-167 tok/s for chat and
  prose turns and 185-205 for greedy or code answers.
