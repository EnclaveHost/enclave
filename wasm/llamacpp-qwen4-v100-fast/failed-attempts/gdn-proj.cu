#include "ssm-conv.cuh"
#include "gdn-proj.cuh"
#include "mmvq.cuh"
#include "quantize.cuh"
#include "unary.cuh"
#include "vecdotq.cuh"

// The input side of a gated-delta-net layer for a small batch in one kernel (GGML_CUDA_FUSION_GDNPROJ=1):
//   qkvz = W_qkvz . x          Q8_0 [2048 -> 12288]
//   ba   = W_ba . x            Q8_0 [2048 -> 64], the same x
//   conv = silu(conv1d([history | qkv])) over the first C rows of qkvz, and the new history
// Before, these were the MMVQ kernel, a second MMVQ kernel, and a kernel that read qkv back for the convolution. The
// convolution of a channel needs nothing but that channel's row of the product, so it is the epilogue of the thread
// that has the row; the rows of W_ba are extra blocks of the same launch.
// (ninfer's Volta port does the same in its volta_gdn_qpn_conv_control kernel.)
// The matmul is the loop of mul_mat_vec_q for Q8_0 with its Volta parameters (4 warps, 2 rows per block), the
// convolution the arithmetic of ssm_conv_state_f32: the same values as the separate kernels.

#define GP_NWARPS 4
#define GP_RPB    2

struct gdn_proj_args {
    const void * w1;       // qkvz weights
    const void * w2;       // control weights or nullptr
    const void * y;        // Q8_1 x
    float *      dst1;
    float *      dst2;
    int64_t      s_row1, s_row2;   // blocks per row
    int64_t      s_col_y;          // Q8_1 blocks per token
    int64_t      s_dst1, s_dst2;   // floats per token
    int          n1, n2;
    // convolution over rows [0, C) of dst1
    int             C;
    const float *   state;
    int64_t         state_sj;
    const int32_t * cols;
    const float *   wconv;
    int64_t         s_wconv;
    float *         conv_dst;
    int64_t         s_conv_dst;
    float *         store;
    int64_t         store_sj;
    int             n_dst;
};

template <int T>
__launch_bounds__(GP_NWARPS*WARP_SIZE, 1)
static __global__ void gdn_proj(const gdn_proj_args a) {
    ggml_cuda_pdl_lc();
    constexpr int qk  = QK8_0;
    constexpr int qi  = QI8_0;
    constexpr int vdr = VDR_Q8_0_Q8_1_MMVQ;
    constexpr int blocks_per_iter  = vdr * GP_NWARPS*WARP_SIZE / qi;
    constexpr int blocks_per_row_x = 2048 / qk;

    const int  tid  = WARP_SIZE*threadIdx.y + threadIdx.x;
    const int  row0 = GP_RPB*blockIdx.x;
    const bool second = row0 >= a.n1;
    ggml_cuda_pdl_sync();

    const void *  vx         = second ? a.w2 : a.w1;
    const int64_t stride_row = second ? a.s_row2 : a.s_row1;
    const int     kbx_offset = (second ? row0 - a.n1 : row0)*stride_row;
    const block_q8_1 * y = (const block_q8_1 *) a.y;

    // the thread that will have row row0 + threadIdx.x reads that channel's window and conv weights now: the reads are
    // in flight during the matmul instead of after it
    const bool conv_lane = !second && threadIdx.y == 0 && threadIdx.x < GP_RPB && row0 + (int) threadIdx.x < a.C;
    float cw[4]  = { 0.0f, 0.0f, 0.0f, 0.0f };
    float win[3] = { 0.0f, 0.0f, 0.0f };
    if (conv_lane) {
        const int row = row0 + threadIdx.x;
#pragma unroll
        for (int k = 0; k < 4; ++k) {
            cw[k] = a.wconv[row*a.s_wconv + k];
        }
#pragma unroll
        for (int k = 0; k < 3; ++k) {
            const int64_t jc = a.cols ? a.cols[k] : k;
            win[k] = a.state[row + jc*a.state_sj];
        }
    }

    float tmp[T][GP_RPB];
#pragma unroll
    for (int j = 0; j < T; ++j) {
#pragma unroll
        for (int i = 0; i < GP_RPB; ++i) {
            tmp[j][i] = 0.0f;
        }
    }
    for (int kbx = tid / (qi/vdr); kbx < blocks_per_row_x; kbx += blocks_per_iter) {
        const int kby = kbx * (qk/QK8_1);
        const int kqs = vdr * (tid % (qi/vdr));
#pragma unroll
        for (int j = 0; j < T; ++j) {
#pragma unroll
            for (int i = 0; i < GP_RPB; ++i) {
                tmp[j][i] += vec_dot_q8_0_q8_1(vx, &y[j*a.s_col_y + kby], kbx_offset + i*stride_row + kbx, kqs);
            }
        }
    }

    __shared__ float tmp_shared[GP_NWARPS - 1][T][GP_RPB][WARP_SIZE];
    if (threadIdx.y > 0) {
#pragma unroll
        for (int j = 0; j < T; ++j) {
#pragma unroll
            for (int i = 0; i < GP_RPB; ++i) {
                tmp_shared[threadIdx.y - 1][j][i][threadIdx.x] = tmp[j][i];
            }
        }
    }
    __syncthreads();
    if (threadIdx.y > 0) {
        return;
    }
#pragma unroll
    for (int j = 0; j < T; ++j) {
#pragma unroll
        for (int i = 0; i < GP_RPB; ++i) {
#pragma unroll
            for (int l = 0; l < GP_NWARPS - 1; ++l) {
                tmp[j][i] += tmp_shared[l][j][i][threadIdx.x];
            }
            tmp[j][i] = warp_reduce_sum<WARP_SIZE>(tmp[j][i]);
        }
    }

#pragma unroll
    for (int i = 0; i < GP_RPB; ++i) {
        if (threadIdx.x != i) {
            continue;
        }
        if (second) {
            const int row = row0 - a.n1 + i;
            if (row < a.n2) {
#pragma unroll
                for (int j = 0; j < T; ++j) {
                    a.dst2[j*a.s_dst2 + row] = tmp[j][i];
                }
            }
            continue;
        }
        const int row = row0 + i;
#pragma unroll
        for (int j = 0; j < T; ++j) {
            a.dst1[j*a.s_dst1 + row] = tmp[j][i];
        }
        if (row < a.C) {
            // columns of [window | x] of this channel (the window was read at the start, before the store overwrites it)
            float in[3 + T];
#pragma unroll
            for (int k = 0; k < 3; ++k) {
                in[k] = win[k];
            }
#pragma unroll
            for (int j = 0; j < T; ++j) {
                in[3 + j] = tmp[j][i];
            }
#pragma unroll
            for (int j = 0; j < T; ++j) {
                float sumf = 0.0f;
#pragma unroll
                for (int k = 0; k < 4; ++k) {
                    sumf += in[j + k] * cw[k];
                }
                a.conv_dst[j*a.s_conv_dst + row] = ggml_cuda_op_silu_single(sumf + 0.0f);
            }
            const int first = 3 + T - a.n_dst;
            for (int k = 0; k < a.n_dst; ++k) {
                a.store[row + k*a.store_sj] = in[first + k];
            }
        }
    }
}

bool ggml_cuda_fusion_gdnproj_enabled() {
    static const bool e = [] { const char * s = getenv("GGML_CUDA_FUSION_GDNPROJ"); return s != nullptr && atoi(s) != 0; }();
    return e;
}

bool ggml_cuda_gdn_proj_supported(const ggml_tensor * w1, const ggml_tensor * x, const ggml_tensor * dst1, const ggml_tensor * w2, const ggml_tensor * dst2) {
    const auto q8 = [](const ggml_tensor * w) {
        return w->type == GGML_TYPE_Q8_0 && w->ne[0] == 2048 && w->ne[2] == 1 && w->ne[3] == 1 && w->nb[0] == sizeof(block_q8_0) &&
            w->nb[1] % sizeof(block_q8_0) == 0;
    };
    const int64_t T = x->ne[1];
    if (!q8(w1) || x->type != GGML_TYPE_F32 || x->ne[0] != 2048 || T < 2 || T > 8 || x->ne[2] != 1 || x->ne[3] != 1 ||
            dst1->type != GGML_TYPE_F32 || dst1->ne[0] != w1->ne[1] || dst1->ne[1] != T || w1->ne[1] % GP_RPB != 0 || w1->ne[1] > INT32_MAX / 128 ||
            dst1->nb[0] != sizeof(float) || dst1->nb[1] % sizeof(float) != 0) {
        return false;
    }
    if (w2 != nullptr && (!q8(w2) || dst2->type != GGML_TYPE_F32 || dst2->ne[0] != w2->ne[1] || dst2->ne[1] != T || w2->ne[1] > 4096 ||
            dst2->nb[0] != sizeof(float) || dst2->nb[1] % sizeof(float) != 0)) {
        return false;
    }
    return true;
}

void ggml_cuda_op_gdn_proj(ggml_backend_cuda_context & ctx, const ggml_tensor * w1, const ggml_tensor * x, ggml_tensor * dst1,
                           const ggml_tensor * w2, ggml_tensor * dst2, const ggml_cuda_ssm_conv_state & cs, const ggml_tensor * conv_w, ggml_tensor * conv_dst) {
    cudaStream_t stream = ctx.stream();
    const int T = x->ne[1];

    const int64_t ne10_padded = GGML_PAD(x->ne[0], MATRIX_ROW_PADDING);
    const size_t  nbytes_q8   = (size_t) T*ne10_padded*sizeof(block_q8_1)/QK8_1;
    const char *  xq          = ggml_cuda_q8_share_get(ctx, x, ne10_padded, nbytes_q8, stream);
    ggml_cuda_pool_alloc<char> xq_own(ctx.pool());
    if (xq == nullptr) {
        xq_own.alloc(nbytes_q8);
        quantize_row_q8_1_cuda(x->data, x->type, xq_own.get(), x->ne[0], x->nb[1]/sizeof(float), x->nb[2]/sizeof(float), x->nb[3]/sizeof(float),
                               ne10_padded, T, 1, 1, stream);
        xq = xq_own.get();
    }

    gdn_proj_args a = {};
    a.w1      = w1->data;
    a.w2      = w2 ? w2->data : nullptr;
    a.y       = xq;
    a.dst1    = (float *) dst1->data;
    a.dst2    = dst2 ? (float *) dst2->data : nullptr;
    a.s_row1  = w1->nb[1]/sizeof(block_q8_0);
    a.s_row2  = w2 ? w2->nb[1]/sizeof(block_q8_0) : 0;
    a.s_col_y = ne10_padded/QK8_1;
    a.s_dst1  = dst1->nb[1]/sizeof(float);
    a.s_dst2  = dst2 ? dst2->nb[1]/sizeof(float) : 0;
    a.n1      = w1->ne[1];
    a.n2      = w2 ? w2->ne[1] : 0;
    a.C          = conv_dst->ne[0];
    a.state      = cs.state;
    a.state_sj   = cs.state_sj;
    a.cols       = cs.cols;
    a.wconv      = (const float *) conv_w->data;
    a.s_wconv    = conv_w->nb[1]/sizeof(float);
    a.conv_dst   = (float *) conv_dst->data;
    a.s_conv_dst = conv_dst->nb[1]/sizeof(float);
    a.store      = cs.store;
    a.store_sj   = cs.store_sj;
    a.n_dst      = cs.n_dst;

    const int nblocks = (a.n1 + GP_RPB - 1)/GP_RPB + (a.n2 + GP_RPB - 1)/GP_RPB;
    const ggml_cuda_kernel_launch_params params(dim3(nblocks, 1, 1), dim3(WARP_SIZE, GP_NWARPS, 1), 0, stream);
#define GP_CASE(TT) case TT: ggml_cuda_kernel_launch(gdn_proj<TT>, params, a); break;
    switch (T) {
        GP_CASE(2)
        GP_CASE(3)
        GP_CASE(4)
        GP_CASE(5)
        GP_CASE(6)
        GP_CASE(7)
        GP_CASE(8)
    }
#undef GP_CASE
}
