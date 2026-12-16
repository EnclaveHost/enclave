#!/bin/bash
# Full-GPU Qwen4-35B-A3B (Q4_K_M) on the free V100, our llama.cpp fork built with nvcc.
# Optional: LLAMA_SPEC_ADAPTIVE=1 LLAMA_SPEC_ADAPTIVE_TOKEN_MS=2.6 LLAMA_SPEC_ADAPTIVE_MARGIN=0.1 with --spec-draft-n-max 7
# switches between draft lengths 3 and 7 from recent acceptance: +6-7% on code, about the same on prose (133.9 vs 132.8 overall).
# DFlash2 speculative decoding, 8-bit draft model, draft length 1-4 from the draft's confidence (see below; 195.7 tok/s on
# the six-prompt benchmark with every switch in this file, 133 with none and a fixed length of 3; MTP at
# draft length 2 gives 117: SPEC="--spec-type draft-mtp --spec-draft-n-max 2 --no-spec-draft-backend-sampling"). --lazy-mode off with --load-mode none reads the per-layer
# embedding table (11.5 GB) into anonymous memory: it is read on the host for every token and decode
# collapses to 5-30 tok/s if it is left as page cache and evicted. mlock is refused here (RLIMIT_MEMLOCK
# hard limit is 8 MB, root-only), so the unit is started with MemoryLow=16G to protect it from reclaim.
# Run as its own systemd user unit, never inside eyesoff35.service:
#   systemd-run --user --unit=gpu35-serve --collect -p MemoryLow=16G -p MemoryHigh=56G -p MemoryMax=64G \
#     -p StandardOutput=append:$PWD/serve-gpu35.log -p StandardError=append:$PWD/serve-gpu35.log $PWD/serve-gpu35.sh
export CUDA_VISIBLE_DEVICES=GPU-042eb279-e6e6-9866-5823-015b8d26946a
# fused hyper-connection mix (ggml-cuda/hc-mix.cu): about 2% faster rounds, equivalent but not bit-identical output
export GGML_CUDA_FUSION_HCMIX=${GGML_CUDA_FUSION_HCMIX:-1}
# fused FFN control path (router + shared gate, shared expert, weighted sum), see ggml-cuda/ffn-ctl.cu
export GGML_CUDA_FUSION_FFNCTL=${GGML_CUDA_FUSION_FFNCTL:-1}
# a cached graph and scheduler per small batch shape: no rebuild when the draft context alternates its two graphs
export LLAMA_GRAPH_SHAPE_SLOTS=${LLAMA_GRAPH_SHAPE_SLOTS:-16}
# greedy / top-k readout of the vocabulary head from a 1-bit scan plus exact scores of the candidates (head-cand.cu).
# 1: the draft's candidates only (a miss lowers the acceptance, nothing else). 2: also the target's greedy token, with
# the exact full scan wherever the winner is less than GGML_CUDA_HEAD_CAND_Z0 sd above the mean logit: 0 of 10808
# checked outputs differed from the full scan (9 without that fallback), see ENGINE-NOTES.md. 0 turns it off.
export GGML_CUDA_HEAD_CAND=${GGML_CUDA_HEAD_CAND:-2}
# three magnitude planes in the target's scan and the full scan below 8 sd: 0 of 10808 checked outputs differ, the
# full scan runs for 0.8% of the outputs on the bench4 prompts (4% on varied prompts)
export GGML_CUDA_HEAD_CAND_PLANES=${GGML_CUDA_HEAD_CAND_PLANES:-3}
export GGML_CUDA_HEAD_CAND_Z0=${GGML_CUDA_HEAD_CAND_Z0:-8}
# a stricter filter for the draft's candidates (a miss there only changes what is drafted): the same speed and acceptance
# on 20 varied prompts, more acceptance on the long bench4 prompt
export GGML_CUDA_HEAD_CAND_C1_DRAFT=${GGML_CUDA_HEAD_CAND_C1_DRAFT:-3.25}
# tokens of a batch keep a shared expert in the same top-k slot, the expert kernels then read it once (topk-moe.cu)
export GGML_CUDA_MOE_ALIGN=${GGML_CUDA_MOE_ALIGN:-1}
# attention of a small batch over a short window on the keys the mask keeps only (fattn-small.cu): within 0.4% of the
# generic half-precision kernel on live calls, not bit-identical
export GGML_CUDA_FATTN_SMALL=${GGML_CUDA_FATTN_SMALL:-1}
# TOP_K of short rows (the 64 indexer scores per token) in one kernel; equal scores may come out in another order
export GGML_CUDA_TOPK_RANK=${GGML_CUDA_TOPK_RANK:-1}
# draft length from the draft's own confidence: up to 4 tokens are drafted, and the draft is cut at the first position
# where the product of the selector's confidences (its estimate that the whole prefix is accepted) falls below
# --spec-draft-p-min 0.4; the first token is always kept. The output is unchanged (the target still verifies every
# token), only the number of verified rows per round varies: 193 vs 184 tok/s on bench4, 181 vs 175 on bench-big.
export LLAMA_SPEC_PMIN_CUM=${LLAMA_SPEC_PMIN_CUM:-1}
export LLAMA_SPEC_PMIN_LO=${LLAMA_SPEC_PMIN_LO:-1}
M=/vm/enclave-volumes/.src/qwen4-35b-a3b-gguf/Qwen4-35B-A3B-UD-Q4_K_M-00001-of-00002.gguf
exec /vm/nn2code/llama-build-new-nvcc/bin/llama-server -m $M --alias qwen4-35b-a3b-gpu \
  --device CUDA0 -ngl 99 -t 4 -c ${CTX:-32768} -np 1 --load-mode ${LOADMODE:-none} --lazy-mode off --cache-ram 256 --reasoning off --jinja --no-webui -bs \
  ${SPEC:--md /vm/nn2code/spill/eyesoff35/shielded35/dflash2/out/Qwen4-35B-A3B-DFlash2-q8_0-headq4.gguf --spec-type draft-dflash2 --spec-draft-n-max 4 --spec-draft-p-min 0.4 -ngld 99} \
  --host 127.0.0.1 --port 8474
