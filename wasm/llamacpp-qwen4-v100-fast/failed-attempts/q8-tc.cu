// FAILED ATTEMPT (2026-12-16): dense Q8_0 matmuls on the tensor cores from a packed copy of the weights (GGML_CUDA_Q8_TC=1).
// Correct, and in isolation (back to back launches) flat in the number of columns: 12288 x 2048 in 39 us for 4 and 8
// columns. In the model it does not pay: the FP16 conversion of the activations is one more launch per input, and the
// rounds take 15.9 ms against 14.5 (draft 3, all matrices), 14.6 with only the matrices of >= 8192 rows; with draft 7
// 21.2 ms either way. The dense matmuls are about 1 ms of the 6 ms that four more tokens cost; the experts are 2.6 ms.
// Needs in common.cuh: x16_share_slot x16_share[4], q8_tc_weights map, q8_tc_bytes (see engine history), and the hook in
// ggml_cuda_mul_mat_vec_q.

#include "q8-tc.cuh"

#include <cstring>

// Dense Q8_0 matmuls of a small batch (2-8 columns) on the Volta tensor cores. GGML_CUDA_Q8_TC=1.
//
// MMVQ does an 8-bit dot product per weight and column: its time grows with the number of columns, which is what makes
// an extra verified token of a speculative round expensive. A tensor core instruction multiplies 4 values of 8 weight
// rows with 8 columns at once; what it needs is the weights as FP16 in registers, in a fixed lane <-> row layout.
// Q8_0 gets there cheaply: int8 -> FP16 is one conversion, the scale of the 32-value block one multiply. So:
//  * on first use a matrix gets a device copy in tile order (ggml_cuda_q8_tc_pack): for every group of 32 rows and
//    every 16 values of K, the 16 bytes of each of the 32 rows, placed so that lane l of a warp reads the row whose
//    fragment it holds, all 32 lanes one contiguous 512 byte read; the block scales likewise. 1.06x the matrix.
//  * the activations are converted to FP16 once per input (divided by a power of two per column so that they cannot
//    overflow) and shared between the matmuls of that input,
//  * a block of W warps takes 32 rows, its warps split K; mma.sync m8n8k4 with FP32 accumulation.
// The same time for 2 to 8 columns (12288 x 2048: 39 us against 46 / 58 for MMVQ at 4 / 8 columns; 2048 x 2048: 8 us).
// This is the scheme of the direct kernels of ninfer's Volta port (github.com/Neroued/ninfer, Apache-2.0,
// src/ops/linear/kernels/volta/prepared_qpn.cuh), whose weights are FP8; the lane <-> fragment mapping is taken from it.
// Weights (scaled) and activations are rounded to FP16 instead of the activations to 8 bits: not bit-identical to MMVQ.

static __device__ __forceinline__ void q8tc_mma(float (&d)[8], unsigned a0, unsigned a1, unsigned b0, unsigned b1) {
    asm volatile("mma.sync.aligned.m8n8k4.row.col.f32.f16.f16.f32 "
                 "{%0,%1,%2,%3,%4,%5,%6,%7}, {%8,%9}, {%10,%11}, "
                 "{%0,%1,%2,%3,%4,%5,%6,%7};"
                 : "+f"(d[0]), "+f"(d[1]), "+f"(d[2]), "+f"(d[3]), "+f"(d[4]), "+f"(d[5]), "+f"(d[6]), "+f"(d[7])
                 : "r"(a0), "r"(a1), "r"(b0), "r"(b1));
}

// tile order: one block of 32 threads per (group of 32 rows, chunk of 16 values). Lane l holds row qp*8 + r of the group.
static __global__ void q8tc_pack(const block_q8_0 * w, const int64_t stride_row, uint4 * wq, half * ws, const int chunks) {
    const int lane = threadIdx.x;
    const int qp   = (lane >> 2) & 3;
    const int r    = (lane & 3) + ((lane & 16) ? 4 : 0);
    const int64_t g = blockIdx.x / chunks;
    const int     c = blockIdx.x % chunks;
    const block_q8_0 * b = w + (g*32 + qp*8 + r)*stride_row + c/2;
    int8_t v[16];
    for (int k = 0; k < 16; k++) {
        v[k] = b->qs[16*(c & 1) + k];
    }
    uint4 out;
    memcpy(&out, v, 16);
    wq[(g*chunks + c)*32 + lane] = out;
    if ((c & 1) == 0) {
        ws[(g*(chunks/2) + c/2)*32 + lane] = b->d;
    }
}

// x [K, T] F32 -> FP16, divided by the power of two above the largest |x| of the column. One block per column.
static __global__ void q8tc_prep_x(const float * x, const int64_t stride_x, half * x16, float * xscale, const int K) {
    ggml_cuda_pdl_lc();
    const int t   = blockIdx.x;
    const int tid = threadIdx.x;
    ggml_cuda_pdl_sync();
    const float * xt = x + t*stride_x;
    __shared__ float s_max[8];
    float m = 0.0f;
    for (int i = tid; i < K; i += 256) {
        m = fmaxf(m, fabsf(xt[i]));
    }
#pragma unroll
    for (int offset = 16; offset > 0; offset >>= 1) {
        m = fmaxf(m, __shfl_xor_sync(0xffffffff, m, offset, 32));
    }
    if (tid % 32 == 0) {
        s_max[tid / 32] = m;
    }
    __syncthreads();
    m = s_max[0];
#pragma unroll
    for (int w = 1; w < 8; w++) {
        m = fmaxf(m, s_max[w]);
    }
    int e = 0;
    const float fr    = frexpf(m, &e);
    const float scale = (m > 0.0f && m < 3.0e38f && fr == fr) ? ldexpf(1.0f, e) : 1.0f;
    const float inv   = 1.0f / scale;
    if (tid == 0) {
        xscale[t] = scale;
    }
    half * dst = x16 + (int64_t) t*K;
    for (int i = tid; i < K; i += 256) {
        dst[i] = __float2half(xt[i]*inv);
    }
}

// Block: W warps, 32 rows (group blockIdx.x), the warps split the K chunks. Grid: rows / 32.
template <int W>
__launch_bounds__(W*32, 16/W)
static __global__ void q8tc_mul(const uint4 * GGML_CUDA_RESTRICT wq, const half * GGML_CUDA_RESTRICT ws, const half * GGML_CUDA_RESTRICT x16,
                                const float * GGML_CUDA_RESTRICT xscale, float * GGML_CUDA_RESTRICT dst, const int64_t stride_dst, const int K, const int T) {
#if __CUDA_ARCH__ >= 700
    ggml_cuda_pdl_lc();
    __shared__ float partial[W][8*32];
    const int lane = threadIdx.x & 31;
    const int warp = threadIdx.x >> 5;
    const int qp   = (lane >> 2) & 3;
    const int r    = (lane & 3) + ((lane & 16) ? 4 : 0);
    const int64_t g = blockIdx.x;
    const int chunks = K/16;
    const int per    = chunks/W;
    const int begin  = warp*per;
    const int end    = begin + per;
    ggml_cuda_pdl_sync();
    const uint4 * cp = wq + (g*chunks + begin)*32 + lane;
    const half *  sp = ws + (g*(chunks/2) + begin/2)*32 + lane;
    const uint4 * xt = r < T ? (const uint4 *) (x16 + (int64_t) r*K) : nullptr;

    float c[8] = {};
    for (int cb = begin; cb < end; cb += 2) {
        const uint4 cw0 = cp[0];
        const uint4 cw1 = cp[32];
        const half2 sc  = __half2half2(sp[0]);
        cp += 64;
        sp += 32;
#pragma unroll
        for (int u = 0; u < 2; u++) {
            const uint4 cw = u ? cw1 : cw0;
            const unsigned * wd = (const unsigned *) &cw;
            half2 b[8];
#pragma unroll
            for (int v = 0; v < 4; v++) {
                const int w = (int) wd[v];
                b[2*v]     = __hmul2(__halves2half2(__int2half_rn((w << 24) >> 24), __int2half_rn((w << 16) >> 24)), sc);
                b[2*v + 1] = __hmul2(__halves2half2(__int2half_rn((w << 8) >> 24),  __int2half_rn(w >> 24)), sc);
            }
            const unsigned * bv = (const unsigned *) b;
            uint4 raw[2] = {};
            if (xt) {
                raw[0] = xt[(cb + u)*2];
                raw[1] = xt[(cb + u)*2 + 1];
            }
            const unsigned * av = (const unsigned *) raw;
#pragma unroll
            for (int j = 0; j < 8; j += 2) {
                q8tc_mma(c, av[j], av[j + 1], bv[j], bv[j + 1]);
            }
        }
    }
#pragma unroll
    for (int i = 0; i < 8; ++i) {
        const int token = (i & 2) | ((lane & 16) ? 4 : 0) | (lane & 1);
        const int col   = (i & 1) | (lane & 2) | ((i >> 2) << 2);
        partial[warp][token*32 + qp*8 + col] = c[i];
    }
    __syncthreads();
    for (int e = threadIdx.x; e < T*32; e += W*32) {
        float v = 0.0f;
#pragma unroll
        for (int w = 0; w < W; w++) {
            v += partial[w][e];
        }
        dst[(int64_t) (e >> 5)*stride_dst + g*32 + (e & 31)] = v * xscale[e >> 5];
    }
#else
    GGML_UNUSED_VARS(wq, ws, x16, xscale, dst, stride_dst, K, T);
    NO_DEVICE_CODE;
#endif
}

bool ggml_cuda_q8_tc_enabled() {
    static const bool e = [] { const char * s = getenv("GGML_CUDA_Q8_TC"); return s != nullptr && atoi(s) != 0; }();
    return e;
}

// the packed copy of a weight matrix, built on first use on a stream of its own (the caller may be capturing a graph)
static const ggml_backend_cuda_context::q8_tc_weights * q8tc_weights(ggml_backend_cuda_context & ctx, const ggml_tensor * w) {
    auto it = ctx.q8_tc.find(w->data);
    if (it != ctx.q8_tc.end()) {
        return it->second.wq != nullptr && it->second.rows == w->ne[1] && it->second.cols == w->ne[0] ? &it->second : nullptr;
    }
    static const size_t budget = [] { const char * e = getenv("GGML_CUDA_Q8_TC_MAX_MB"); return (size_t) (e ? atoll(e) : 4096) << 20; }();
    ggml_backend_cuda_context::q8_tc_weights & s = ctx.q8_tc[w->data];
    s.rows = w->ne[1];
    s.cols = w->ne[0];
    const int64_t M = w->ne[1], K = w->ne[0];
    const size_t  nq = (size_t) M*K, ns = (size_t) M*K/16;
    if (ctx.q8_tc_bytes + nq + ns > budget) {
        return nullptr; // stays unpacked: MMVQ
    }
    if (cudaMalloc((void **) &s.wq, nq) != cudaSuccess || cudaMalloc((void **) &s.ws, ns) != cudaSuccess) {
        (void) cudaGetLastError();
        if (s.wq) { (void) cudaFree(s.wq); }
        s.wq = nullptr;
        s.ws = nullptr;
        return nullptr;
    }
    ctx.q8_tc_bytes += nq + ns;
    cudaStream_t st;
    CUDA_CHECK(cudaStreamCreateWithFlags(&st, cudaStreamNonBlocking));
    const int chunks = K/16;
    q8tc_pack<<<(M/32)*chunks, 32, 0, st>>>((const block_q8_0 *) w->data, (int64_t) (w->nb[1]/sizeof(block_q8_0)), (uint4 *) s.wq, (half *) s.ws, chunks);
    CUDA_CHECK(cudaGetLastError());
    CUDA_CHECK(cudaStreamSynchronize(st));
    CUDA_CHECK(cudaStreamDestroy(st));
    return &s;
}

// FP16 activations of x, shared between the matmuls that read it
static const ggml_backend_cuda_context::x16_share_slot * q8tc_x16(ggml_backend_cuda_context & ctx, const ggml_tensor * x, cudaStream_t stream) {
    typedef ggml_backend_cuda_context::x16_share_slot slot_t;
    const int K = x->ne[0], T = x->ne[1];
    slot_t * lru = &ctx.x16_share[0];
    for (slot_t & s : ctx.x16_share) {
        if (s.valid && s.src == (const char *) x->data && s.K == K && s.T == T && s.stride == (int64_t) x->nb[1] && s.stream == stream) {
            s.used = ++ctx.q8_share_clock;
            return &s;
        }
        if (!s.valid && lru->valid) {
            lru = &s;
        } else if (s.valid == lru->valid && s.used < lru->used) {
            lru = &s;
        }
    }
    slot_t & s = *lru;
    if (s.buf == nullptr) {
        CUDA_CHECK(cudaMalloc((void **) &s.buf, 8*GGML_CUDA_X16_SHARE_K*sizeof(half)));
        CUDA_CHECK(cudaMalloc((void **) &s.scale, 8*sizeof(float)));
    }
    ggml_cuda_kernel_launch(q8tc_prep_x, ggml_cuda_kernel_launch_params(dim3(T, 1, 1), dim3(256, 1, 1), 0, stream),
        (const float *) x->data, (int64_t) (x->nb[1]/sizeof(float)), (half *) s.buf, s.scale, K);
    s.src      = (const char *) x->data;
    s.src_size = ggml_nbytes(x);
    s.K        = K;
    s.T        = T;
    s.stride   = x->nb[1];
    s.stream   = stream;
    s.used     = ++ctx.q8_share_clock;
    s.valid    = true;
    return &s;
}

bool ggml_cuda_q8_tc(ggml_backend_cuda_context & ctx, const ggml_tensor * w, const ggml_tensor * x, ggml_tensor * dst, cudaStream_t stream) {
    const int64_t K = w->ne[0], M = w->ne[1], T = x->ne[1];
    if (ggml_cuda_info().devices[ggml_cuda_get_device()].cc < 700 || ggml_cuda_get_device() != ctx.device ||
            w->type != GGML_TYPE_Q8_0 || x->type != GGML_TYPE_F32 || dst->type != GGML_TYPE_F32 ||
            w->ne[2] != 1 || w->ne[3] != 1 || x->ne[2] != 1 || x->ne[3] != 1 || x->ne[0] != K || T < 2 || T > 8 ||
            K % 256 != 0 || K > GGML_CUDA_X16_SHARE_K || M % 32 != 0 || M < 32 || M > (1 << 20) ||
            w->nb[0] != sizeof(block_q8_0) || w->nb[1] % sizeof(block_q8_0) != 0 || x->nb[0] != sizeof(float) || x->nb[1] % sizeof(float) != 0 ||
            dst->ne[0] != M || dst->ne[1] != T || dst->nb[0] != sizeof(float) || dst->nb[1] % sizeof(float) != 0 ||
            ggml_backend_buffer_get_usage(w->buffer) != GGML_BACKEND_BUFFER_USAGE_WEIGHTS) {
        return false;
    }
    static const int min_rows = [] { const char * e = getenv("GGML_CUDA_Q8_TC_MIN_ROWS"); return e ? atoi(e) : 0; }();
    static const int min_t    = [] { const char * e = getenv("GGML_CUDA_Q8_TC_MIN_T");    return e ? atoi(e) : 2; }();
    if (M < min_rows || T < min_t) {
        return false;
    }
    const auto * pw = q8tc_weights(ctx, w);
    if (pw == nullptr) {
        return false;
    }
    const auto * px = q8tc_x16(ctx, x, stream);
    const int groups = M/32;
    const int64_t stride_dst = dst->nb[1]/sizeof(float);
    if (groups <= 128) {
        ggml_cuda_kernel_launch(q8tc_mul<8>, ggml_cuda_kernel_launch_params(dim3(groups, 1, 1), dim3(256, 1, 1), 0, stream),
            (const uint4 *) pw->wq, (const half *) pw->ws, (const half *) px->buf, (const float *) px->scale, (float *) dst->data, stride_dst, (int) K, (int) T);
    } else {
        ggml_cuda_kernel_launch(q8tc_mul<4>, ggml_cuda_kernel_launch_params(dim3(groups, 1, 1), dim3(128, 1, 1), 0, stream),
            (const uint4 *) pw->wq, (const half *) pw->ws, (const half *) px->buf, (const float *) px->scale, (float *) dst->data, stride_dst, (int) K, (int) T);
    }
    return true;
}
