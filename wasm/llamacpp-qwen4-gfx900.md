# Qwen4-35B-A3B on gfx900 cards (MI25, WX 9100): fast path for llama.cpp's HIP backend

`llamacpp-qwen4-gfx900.patch` makes llama.cpp run Qwen4-35B-A3B on two 16 GB gfx900 cards, with the MTP head and copies of earlier text as
drafts. In the eyesoff-ai run on the NucBox it answers for `qwen4-35b-a3b` while Shield is off (eyesoff-ai's `shield_off_engine`); with Shield on
that model stays in the guest. It is NOT applied by
`.github/workflows/llamacpp-toolchain.yml` and is in no released engine: replies are unmasked, the engine runs outside the enclave.

- Base: upstream llama.cpp `62e9a6c`. One source for both cards: the patch contains the V100 work it was built on (branch
  `engine/qwen4-v100-fast`). With `GGML_CUDA=ON` for sm_70 it compiles and links; it has NOT been run on a V100 yet, the V100s still serve the
  build from before.
- Model: UD-Q4_K_XL GGUF, drafts from Qwen's 12-07 MTP head (`mtp-1207-q8.gguf`).
- Kernels and methods from [ruby-gfx900](https://github.com/vega-bench/ruby-gfx900) v0.12 (MIT, Copyright (c) 2026 G0ldd1). The files that have
  code from it say so, the licence text is in `ggml/src/ggml-cuda/gcn-qwen4-kernels.h`.

## Measured, 2026-12-24, two MI25 on PCIe Gen2 x1, same prompts, seeds and sampling

| | this engine | ruby-gfx900 v0.12 |
|---|---|---|
| prose, 3 prompts x 20 seeds | 85.4 +- 0.7 tok/s | 78.4 +- 0.8 |
| reasoning, 5 seeds | 115.9 | 114.2 |
| code, 5 seeds | 113.0 | 110.3 |
| edit of given code, 5 seeds | 176.8 | 167.5 |
| reading 767 tokens | 0.99 s | 1.15 s |
| reading 5,104 tokens | 4.13 - 4.25 s | 4.39 s |

The first one or two long prompts after a start take up to 4.7 s. Through eyesoff-ai: 80 to 119 tok/s.

## Checked

- Logits against the unmodified slow path: the same best token for 94 to 95% of the positions, median KL divergence 0.006 to 0.007, for chunks of
  4, 7, 512 and 1024 tokens. The slow path differs from itself by as much from one chunk size to another.
- 764 greedy replies to two prompts, one after another: all the same to the last digit of their probabilities.
- Not checked: more than one request at a time (`-np 1`, others wait), pictures, contexts above 32768, other gfx9 cards.

## What cost correctness (keep these in mind before changing the code)

- About 1% of the replies to longer prompts were wrong until checkpoints stopped being copied to the host beside the graphs. They now stay on the
  cards until the server is idle (`llama_async_reads_idle`), go through one pinned buffer and one thread, and the runtime's host memory is the
  driver's (`HSA_USERPTR_FOR_PAGED_MEM=0`). The exact mechanism was not found: with all of this in place the fault has not been seen again.
- An output may lie in the memory of an input that a later launch of the same step still reads. Read all inputs first.
- The short accuracy check (contexts of 512) does not see mistakes of chunks above 512 tokens: run it with `-c 2048` as well.

## What made it fast

- Generation: fewer launches (a launch costs about 10 us whatever it does). Mixers, router with expert selection, linear attention's convolution
  with its copies and gates, and the best tokens of all rows are one launch each. Small uploads and reads of a graph share a launch.
- Prompts: both cards work at the same time. Rows cross as fp16 on streams of their own, because a card on a narrow link starts no launch while
  it sends. The host never waits for a card between chunks.
- `GGML_CUDA_TIMELINE`, `GGML_CUDA_PROF`, `GGML_CUDA_OPREC` and `LLAMA_ROUND_PROF` (comments in the source) show where time goes.

## Build and run

`llamacpp-qwen4-gfx900/`: `build.sh` (ROCm 6.3.4 with rocBLAS; `hipblas.h` and `hip-cmake-shim/` stand in for hipBLAS), `engine.env` (switches),
`gfx900-start.sh` and `in-live.sh` (the two units on the NucBox), `generate-adapter.py` (Ollama's `/api/generate` for eyesoff-ai's upstream
backend; one reply at a time, others are told it is busy and eyesoff-ai falls back), `adapter-test.py`, `shield-check.py` (Shield on: nothing
reaches this engine), `repeat-check.py` (the repeated greedy replies).

Give a ROCm process only the cards it may use through its cgroup (`DeviceAllow`): with a dead card in the machine, one that sees it hangs in the
driver and cannot be killed.

## Copied sequences (2026-12-24)

`llama_memory_recurrent::seq_cp` gives the copy its own cell and a source to read. It did not take over the source's pending
tokens (`rs_pend`), so the copy replayed as many as the cell's last user had left. eyesoff saves prompts as copied sequences:
once its slots were used again, a repeated prompt got short nonsense (15 of 60 replies here, 2 of 60 in the older V100 build,
which has the same line). The copy now takes the source's pending tokens and rollback, and reads through a source nobody has
decoded yet. After it, on a V100 through eyesoff: 0 of 60 nonsense, 12 of 12 new prompts gave the same text when repeated, 12 of
12 second turns right, no nonsense with four chats at once. llama-server on the MI25 does not copy sequences this way.
