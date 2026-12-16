#include "common.cuh"

// Routed expert matmuls of a small batch on the Volta tensor cores, grouped by expert, see mmid-tc.cu.
// Opt-in: GGML_CUDA_MMID_TC=1.
bool ggml_cuda_mmid_tc_enabled();

// gate != nullptr: IQ4_XS gate + up with SwiGLU; else Q5_K down, right after the gate + up call that produced src1.
// Returns false (nothing launched) when the case is not supported.
bool ggml_cuda_mmid_tc(ggml_backend_cuda_context & ctx, const ggml_tensor * src0, const ggml_tensor * src1, const ggml_tensor * ids,
                       ggml_tensor * dst, const ggml_tensor * gate, ggml_glu_op glu_op, cudaStream_t stream);
