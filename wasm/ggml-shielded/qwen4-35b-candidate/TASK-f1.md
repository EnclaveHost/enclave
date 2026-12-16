# TASK f1: keep large attention batches off the broken Volta MMA kernel

File: /vm/nn2code/llama-src-new/ggml/src/ggml-cuda/fattn.cu

1. First: cp fattn.cu fattn.cu.bak-f1   (same directory)
2. In function ggml_cuda_get_best_fattn_kernel there is this block (around line 829):

    if (volta_mma_available(cc) && Q->ne[0] != 40 && Q->ne[0] != 72) {
        if (can_use_vector_kernel && Q->ne[1] * ncols2 <= 2) {
            return BEST_FATTN_KERNEL_VEC;
        }
        if (Q->ne[1] * ncols2 <= 16) {
            return tile_kernel; // On Volta tensor cores are only faster for sufficiently large matrices.
        }
        return BEST_FATTN_KERNEL_MMA_F16;
    }

   Replace ONLY the line `        return BEST_FATTN_KERNEL_MMA_F16;` inside that block (the one right
   before the block's closing brace) with these three lines:

        // The Volta MMA kernel returns NaN in this build (test-backend-ops, V100, 2026-12-15):
        // use the tile kernel unless GGML_CUDA_VOLTA_MMA=1 asks for the MMA kernel.
        return getenv("GGML_CUDA_VOLTA_MMA") ? BEST_FATTN_KERNEL_MMA_F16 : tile_kernel;

3. Change nothing else. Do not build. Then run: diff fattn.cu.bak-f1 fattn.cu   and show the output.
