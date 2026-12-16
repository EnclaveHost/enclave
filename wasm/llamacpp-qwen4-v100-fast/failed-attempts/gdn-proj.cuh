#include "common.cuh"

// include ssm-conv.cuh before this header (it has no include guard): ggml_cuda_ssm_conv_state

// The Q8_0 projections of a gated-delta-net layer with the convolution as their epilogue, see gdn-proj.cu.
// Opt-in: GGML_CUDA_FUSION_GDNPROJ=1.
bool ggml_cuda_fusion_gdnproj_enabled();

// w1: Q8_0 [2048, n1] (n1 even), x: F32 [2048, T] with T in 2..8, dst1: [n1, T]; w2 / dst2 (optional): Q8_0 [2048, n2] / [n2, T]
bool ggml_cuda_gdn_proj_supported(const ggml_tensor * w1, const ggml_tensor * x, const ggml_tensor * dst1, const ggml_tensor * w2, const ggml_tensor * dst2);

// cs: the window / store description of ggml_cuda_op_ssm_conv_state for one sequence, state_sc = store_sc = 1, cs.x unused:
// the convolution reads rows [0, conv_dst->ne[0]) of dst1 as they are computed
void ggml_cuda_op_gdn_proj(ggml_backend_cuda_context & ctx, const ggml_tensor * w1, const ggml_tensor * x, ggml_tensor * dst1,
                           const ggml_tensor * w2, ggml_tensor * dst2, const ggml_cuda_ssm_conv_state & cs, const ggml_tensor * conv_w, ggml_tensor * conv_dst);
