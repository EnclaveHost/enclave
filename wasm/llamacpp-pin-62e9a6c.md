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

## Not checked

- this workflow has not run at the new pin (CUDA 12.4, ubuntu-22.04)
- stable-diffusion.cpp at its pin against this ggml (the sd-shim, the WanVAE patch)
- wasmtime with `wasm/wasmtime-nn-ggml.patch` against this tarball; no app was served
- `wasm/ggml-shielded` against the new ggml: the shielded backend intercepts graph ops,
  and upstream changed the delta-net op it sees on the 27B
- any speed number: the fleet's sm_86 / sm_90 cards, the SNP guests, the 27B. Byte
  identity claims in the patch headers were made at `ddd4ec1` and are not re-proven
- the Windows engine (`windows/enclave-engine`) and the patches no workflow applies
  (`llamacpp-gdn-*`, `llamacpp-conv-inplace`, `llamacpp-kv-*`, ...): all still at `ddd4ec1`
- `bench-batch` (wasm/ggml-shielded) fails on Qwen4-35B at this pin: it replays
  positions the model's position check now refuses
