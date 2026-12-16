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

Checked on this branch (2026-12-16): `ggml-shielded.cpp` compiles against llama.cpp
`62e9a6c`; `field-selftest`, `dealt-selftest`, `half-selftest`, `spill-cpu-selftest`
and `postmortem-selftest` pass.

Not checked: any build against the toolchain's pinned llama.cpp (`ddd4ec1`, which
has no `qwen4exp`); an end-to-end shielded run from this branch; the paired
exchange against a real worker; pad accounting under the paired path.

Left out on purpose: the local copy's Makefile edit (it dropped `-lenclave_llama`
and linked a stub so `shielded-calib` built without the shim on one machine).
