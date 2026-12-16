# Qwen4-35B-A3B in the shielded engine (candidate, unreviewed)

The changes to `ggml-shielded.cpp`, `shielded-tee.c`, `shielded-tee.h`,
`shielded-calib.cpp` and `shielded-group-key.h` on this branch are a CANDIDATE.
They are not released, not deployed, and have had no security review.

Provenance: the edits were made on 2026-12-14/15 by the Qwen4-35B-A3B model itself,
working as a coding agent through the local Eyesoff chat, one step list at a time.
The step lists are kept verbatim in `qwen4-35b-candidate/TASK-*.md`. Treat the code as
written by an unreviewed contributor: this is the masking boundary.

What it adds:
- `shielded-group-key.h`: group rows for the `qwen4exp` graph (`hc_ffn_up`,
  `ssm_beta_alpha`, `ple_value`) ahead of the generic rows that mis-fold them.
- `shielded-tee.[ch]`: `sh_link_gemm_paired()`, up to 8 nodes of different groups in
  one round trip, each row masked under a pad of its own group. It needs a worker
  that understands the paired FIELD_GEMM (top bit of m); no deployed worker does.
- `ggml-shielded.cpp`: with `SHIELDED_EXPERT_BATCH=1` and a single token, the
  selected MoE experts of a node go in one paired exchange; otherwise the existing
  per-expert loop. Plus the `qwen4exp` node handling of the step lists.
- `shielded-calib.cpp`: calibration for the same graph.
- `shielded/worker-cuda/worker.cu` (added to this candidate on 2026-12-16, it was missing
  from the first commit): `field_gemm_paired()`, the worker half of the paired exchange.
  A FIELD_GEMM frame with the top bit of m set carries n <= 8 nodes and n rows; the worker
  computes the n x n products in one fused launch and returns the n diagonal rows. int32
  replies only, not captured as a graph. Its step list is `qwen4-35b-candidate/TASK-p1.md`.
  Without this worker `SHIELDED_EXPERT_BATCH=1` cannot be used: an older worker refuses the frame.

Of the step lists, `TASK-b1`, `c1`-`c3`, `f1` and `p1` are the shielded engine and worker;
`TASK-w1` and `w2` are edits to the local chat server's model list and are here only so the
set is complete.

Checked on this branch (2026-12-16): `ggml-shielded.cpp` compiles against llama.cpp
`62e9a6c`; `field-selftest`, `dealt-selftest`, `half-selftest`, `spill-cpu-selftest`
and `postmortem-selftest` pass.

Checked again on 2026-12-16 on branch `engine/llamacpp-pin-qwen4`, where this candidate is
merged with the llama.cpp pin move: Qwen4-35B-A3B Q8_0 runs end to end through the backend
and a scratch worker built from the branch, with experts in the enclave and with
`SHIELDED_EXPERT_OFFLOAD=1 SHIELDED_EXPERT_BATCH=1`, no verification failure in either.
Masked logits are bit-identical to the exact local path (`SHIELDED_LOCAL_EXACT=1`) with the
experts in the enclave, and the paired exchange is bit-identical to one exchange per expert.
`wasm/llamacpp-pin-62e9a6c.md` has the tables.

Still not checked: a CVM, fleet cards, a production worker, pad accounting under the
paired path, speculative decoding, and any review of this code.

Left out on purpose: the local copy's Makefile edit (it dropped `-lenclave_llama`
and linked a stub so `shielded-calib` built without the shim on one machine).
