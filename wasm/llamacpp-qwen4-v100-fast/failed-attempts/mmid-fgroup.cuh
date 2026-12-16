#include "common.cuh"

// Expert matmuls of a small batch grouped by expert, float activations, see mmid-fgroup.cu.
// Opt-in: GGML_CUDA_MMID_FGROUP=1.
bool ggml_cuda_mmid_fgroup_enabled();

// Returns false (nothing launched) when the case is not supported: IQ4_XS gate + up with SwiGLU, or Q5_K without
// gate; 2-8 tokens; F32 src1; no biases, scales or shared expert.
bool ggml_cuda_mmid_fgroup(ggml_backend_cuda_context & ctx, const ggml_tensor * src0, const ggml_tensor * src1, const ggml_tensor * ids,
                           ggml_tensor * dst, const ggml_tensor * gate, ggml_glu_op glu_op, cudaStream_t stream);
