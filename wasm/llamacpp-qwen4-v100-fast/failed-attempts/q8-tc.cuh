#include "common.cuh"

// Dense Q8_0 matmuls of 2-8 columns on the Volta tensor cores, from a packed device copy of the weights, see q8-tc.cu.
// Opt-in: GGML_CUDA_Q8_TC=1. GGML_CUDA_Q8_TC_MAX_MB bounds the memory of the packed copies (default 4096).
bool ggml_cuda_q8_tc_enabled();

// w: Q8_0 [K, M] model weights with K a multiple of 256 and M a multiple of 32, x: F32 [K, T], T in 2..8.
// Returns false (nothing launched) when the case is not supported.
bool ggml_cuda_q8_tc(ggml_backend_cuda_context & ctx, const ggml_tensor * w, const ggml_tensor * x, ggml_tensor * dst, cudaStream_t stream);
