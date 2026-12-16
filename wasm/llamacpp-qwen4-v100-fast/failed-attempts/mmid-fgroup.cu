#include "mmid-fgroup.cuh"
#include "unary.cuh"

// Expert matmuls (MUL_MAT_ID) of a small batch, grouped by expert, with float activations.
//
// The tokens of a batch share experts (4 tokens of a Qwen4-35B-A3B verify batch select about 20 different experts
// with 32 picks, 8 tokens about 31 with 64). The per-pair kernel (mul_mat_vec_q_moe) reads and unpacks an expert
// once per pick, and its integer dot product is bound by instructions on GPUs without a 4x8-bit dot instruction.
// Here a CUDA block handles one expert: every thread unpacks a run of weights to float once and multiplies it with
// the activations of each token that picked the expert (vector loads of the F32 activations, FMA). The expert is
// read once, and the activations are not rounded to 8 bits, so the result is closer to the F32 reference than the
// MMVQ path, but not bit-identical to it.

#define FG_MAX 8            // pairs of one expert computed together
#define FG_JOB (1 + FG_MAX) // ints per pair: count, pairs[FG_MAX]

// One thread per pair p = slot + token*n_used. job[p*FG_JOB] = number of pairs in the group that p leads (the pairs
// follow), 0 if p belongs to the group of an earlier pair, -1 for a skipped (negative) id.
static __global__ void fg_group_pairs(const int32_t * ids, int32_t * job, const int n_pairs, const int n_used, const int ids_stride) {
    ggml_cuda_pdl_lc();
    const int p = blockIdx.x*blockDim.x + threadIdx.x;
    ggml_cuda_pdl_sync();
    if (p >= n_pairs) {
        return;
    }
    auto id_of = [&](const int q) { return ids[(q % n_used) + (q / n_used)*ids_stride]; };
    const int32_t id = id_of(p);
    int32_t * j = job + p*FG_JOB;
    if (id < 0) {
        j[0] = -1;
        return;
    }
    int rank = 0;
    for (int q = 0; q < p; q++) {
        rank += id_of(q) == id;
    }
    if (rank % FG_MAX != 0) {
        j[0] = 0;
        return;
    }
    int n = 0;
    for (int q = p; q < n_pairs && n < FG_MAX; q++) {
        if (id_of(q) == id) {
            j[1 + n++] = q;
        }
    }
    j[0] = n;
}

static __device__ const float fg_kv_iq4nl[16] = { -127, -104, -83, -65, -49, -35, -22, -10, 1, 13, 25, 38, 53, 69, 89, 113 };

struct fg_args {
    const void *    w;      // expert weights (up projection when gate is set)
    const void *    gate;   // gate projection or nullptr
    const float *   x;
    const int32_t * ids;
    const int32_t * job;
    float *         dst;
    int ncols, nrows, n_used, ids_stride;
    int stride_row, stride_channel;         // of w, in blocks
    int x_nchannels, x_stride_channel, x_stride_col; // floats
    int stride_channel_dst, stride_col_dst; // floats
};

#define FG_WARPS 8
#define FG_GU_ROWS_PER_WARP 4

// IQ4_XS gate + up with SwiGLU. Block (32, FG_WARPS), grid (ceil(nrows / (FG_WARPS*FG_GU_ROWS_PER_WARP)), n_pairs).
// A lane handles one 32-weight sub-block of the gate row and of the up row per step, the activations are loaded once
// for both.
template <int M>
static __device__ __forceinline__ void fg_gate_up_iq4xs_body(const fg_args & a, const int32_t * j, const int id) {
    const int lane = threadIdx.x;
    const int warp = threadIdx.y;

    int           tk[M], sl[M];
    const float * xk[M];
#pragma unroll
    for (int k = 0; k < M; k++) {
        const int q = j[1 + k];
        tk[k] = q / a.n_used;
        sl[k] = q % a.n_used;
        xk[k] = a.x + (sl[k] % a.x_nchannels)*a.x_stride_channel + tk[k]*a.x_stride_col;
    }

    const int nsb = a.ncols / 32;
    const block_iq4_xs * wu = (const block_iq4_xs *) a.w    + (int64_t) id*a.stride_channel;
    const block_iq4_xs * wg = (const block_iq4_xs *) a.gate + (int64_t) id*a.stride_channel;

    for (int r = 0; r < FG_GU_ROWS_PER_WARP; r++) {
        const int row = (blockIdx.x*FG_WARPS + warp)*FG_GU_ROWS_PER_WARP + r;
        if (row >= a.nrows) {
            break;
        }
        float au[M], ag[M];
#pragma unroll
        for (int k = 0; k < M; k++) {
            au[k] = 0.0f;
            ag[k] = 0.0f;
        }
        for (int sb = lane; sb < nsb; sb += 32) {
            const int ib = sb & 7;
            const block_iq4_xs * bu = wu + (int64_t) row*a.stride_row + (sb >> 3);
            const block_iq4_xs * bg = wg + (int64_t) row*a.stride_row + (sb >> 3);
            const int ls_u = ((bu->scales_l[ib/2] >> 4*(ib%2)) & 0xf) | (((bu->scales_h >> 2*ib) & 3) << 4);
            const int ls_g = ((bg->scales_l[ib/2] >> 4*(ib%2)) & 0xf) | (((bg->scales_h >> 2*ib) & 3) << 4);
            const float du = __half2float(bu->d) * (ls_u - 32);
            const float dg = __half2float(bg->d) * (ls_g - 32);
            const uint32_t * qu = (const uint32_t *) (bu->qs + 16*ib);
            const uint32_t * qg = (const uint32_t *) (bg->qs + 16*ib);
            const int col0 = sb*32;

            float su[M], sg[M];
#pragma unroll
            for (int k = 0; k < M; k++) {
                su[k] = 0.0f;
                sg[k] = 0.0f;
            }
#pragma unroll
            for (int j4 = 0; j4 < 4; j4++) {
                const uint32_t vu = qu[j4];
                const uint32_t vg = qg[j4];
                float ul[4], uh[4], gl[4], gh[4];
#pragma unroll
                for (int b = 0; b < 4; b++) {
                    ul[b] = fg_kv_iq4nl[(vu >> (8*b    )) & 15];
                    uh[b] = fg_kv_iq4nl[(vu >> (8*b + 4)) & 15];
                    gl[b] = fg_kv_iq4nl[(vg >> (8*b    )) & 15];
                    gh[b] = fg_kv_iq4nl[(vg >> (8*b + 4)) & 15];
                }
#pragma unroll
                for (int k = 0; k < M; k++) {
                    const float4 xl = *(const float4 *) (xk[k] + col0 +      4*j4);
                    const float4 xh = *(const float4 *) (xk[k] + col0 + 16 + 4*j4);
                    su[k] += ul[0]*xl.x + ul[1]*xl.y + ul[2]*xl.z + ul[3]*xl.w + uh[0]*xh.x + uh[1]*xh.y + uh[2]*xh.z + uh[3]*xh.w;
                    sg[k] += gl[0]*xl.x + gl[1]*xl.y + gl[2]*xl.z + gl[3]*xl.w + gh[0]*xh.x + gh[1]*xh.y + gh[2]*xh.z + gh[3]*xh.w;
                }
            }
#pragma unroll
            for (int k = 0; k < M; k++) {
                au[k] += su[k]*du;
                ag[k] += sg[k]*dg;
            }
        }
#pragma unroll
        for (int k = 0; k < M; k++) {
#pragma unroll
            for (int offset = 16; offset > 0; offset >>= 1) {
                au[k] += __shfl_xor_sync(0xffffffff, au[k], offset, 32);
                ag[k] += __shfl_xor_sync(0xffffffff, ag[k], offset, 32);
            }
        }
#pragma unroll
        for (int k = 0; k < M; k++) {
            if (lane == k) {
                a.dst[sl[k]*a.stride_channel_dst + tk[k]*a.stride_col_dst + row] = au[k] * ggml_cuda_op_silu_single(ag[k]);
            }
        }
    }
}

// Q5_K without gate. A lane handles a pair of 32-weight sub-blocks (they share their low-nibble bytes), a warp
// 32 / (ncols / 64) rows per step. Block (32, FG_WARPS), rows per block FG_WARPS * FG_DN_STEPS * 32 / (ncols / 64).
#define FG_DN_STEPS 4

template <int M>
static __device__ __forceinline__ void fg_q5k_body(const fg_args & a, const int32_t * j, const int id) {
    const int lane = threadIdx.x;
    const int warp = threadIdx.y;

    int           tk[M], sl[M];
    const float * xk[M];
#pragma unroll
    for (int k = 0; k < M; k++) {
        const int q = j[1 + k];
        tk[k] = q / a.n_used;
        sl[k] = q % a.n_used;
        xk[k] = a.x + (sl[k] % a.x_nchannels)*a.x_stride_channel + tk[k]*a.x_stride_col;
    }

    const int nsp           = a.ncols / 64; // sub-block pairs per row, a power of two <= 32
    const int rows_per_step = 32 / nsp;
    const int sp            = lane % nsp;
    const int sbk           = sp >> 2;
    const int jp            = sp & 3;
    const int is0           = 2*jp;
    const uint8_t * w = (const uint8_t *) a.w + (int64_t) id*a.stride_channel*sizeof(block_q5_K);

    for (int r = 0; r < FG_DN_STEPS; r++) {
        const int row = ((blockIdx.x*FG_WARPS + warp)*FG_DN_STEPS + r)*rows_per_step + lane / nsp;
        float acc[M];
#pragma unroll
        for (int k = 0; k < M; k++) {
            acc[k] = 0.0f;
        }
        if (row < a.nrows) {
            const uint8_t *  b  = w + ((int64_t) row*a.stride_row + sbk)*sizeof(block_q5_K);
            const uint32_t * h  = (const uint32_t *) b;         // d, dmin, scales[12]
            const uint32_t * qh = (const uint32_t *) (b + 16);
            const uint32_t * qs = (const uint32_t *) (b + 48 + 32*jp);
            const uint32_t h0 = h[0];
            const uint8_t * sc = (const uint8_t *) (h + 1);
            int sc0, m0, sc1, m1;
            {
                const int i0 = is0, i1 = is0 + 1;
                if (i0 < 4) {
                    sc0 = sc[i0] & 63; m0 = sc[i0 + 4] & 63;
                    sc1 = sc[i1] & 63; m1 = sc[i1 + 4] & 63;
                } else {
                    sc0 = (sc[i0 + 4] & 0xF) | ((sc[i0 - 4] >> 6) << 4); m0 = (sc[i0 + 4] >> 4) | ((sc[i0] >> 6) << 4);
                    sc1 = (sc[i1 + 4] & 0xF) | ((sc[i1 - 4] >> 6) << 4); m1 = (sc[i1 + 4] >> 4) | ((sc[i1] >> 6) << 4);
                }
            }
            ggml_half hd, hm;
            memcpy(&hd, &h0, sizeof(hd));
            memcpy(&hm, (const char *) &h0 + 2, sizeof(hm));
            const float d    = __half2float(hd);
            const float dmin = __half2float(hm);
            const float d0 = d*sc0, d1 = d*sc1, n0 = -dmin*m0, n1 = -dmin*m1;
            const int col0 = sbk*256 + 64*jp;

#pragma unroll
            for (int l4 = 0; l4 < 8; l4++) {
                const uint32_t vq = qs[l4];
                const uint32_t vh = qh[l4] >> is0;
                float w0[4], w1[4];
#pragma unroll
                for (int bb = 0; bb < 4; bb++) {
                    const int q0 = ((vq >> (8*bb    )) & 15) | (((vh >> (8*bb    )) & 1) << 4);
                    const int q1 = ((vq >> (8*bb + 4)) & 15) | (((vh >> (8*bb + 1)) & 1) << 4);
                    w0[bb] = d0*q0 + n0;
                    w1[bb] = d1*q1 + n1;
                }
#pragma unroll
                for (int k = 0; k < M; k++) {
                    const float4 xa = *(const float4 *) (xk[k] + col0 +      4*l4);
                    const float4 xb = *(const float4 *) (xk[k] + col0 + 32 + 4*l4);
                    acc[k] += w0[0]*xa.x + w0[1]*xa.y + w0[2]*xa.z + w0[3]*xa.w + w1[0]*xb.x + w1[1]*xb.y + w1[2]*xb.z + w1[3]*xb.w;
                }
            }
        }
#pragma unroll
        for (int k = 0; k < M; k++) {
            for (int offset = nsp/2; offset > 0; offset >>= 1) {
                acc[k] += __shfl_xor_sync(0xffffffff, acc[k], offset, 32);
            }
        }
        if (sp == 0 && row < a.nrows) {
#pragma unroll
            for (int k = 0; k < M; k++) {
                a.dst[sl[k]*a.stride_channel_dst + tk[k]*a.stride_col_dst + row] = acc[k];
            }
        }
    }
}

template <bool gate_up>
static __global__ void fg_kernel(const fg_args a, const int rows_per_block) {
    ggml_cuda_pdl_lc();
    const int p = blockIdx.y;
    ggml_cuda_pdl_sync();
    const int32_t * j = a.job + p*FG_JOB;
    const int       m = j[0];
    if (m == 0) {
        return;
    }
    if (m < 0) {
        // skipped id: zero rows
        const int row0 = blockIdx.x*rows_per_block;
        for (int row = row0 + threadIdx.y*32 + threadIdx.x; row < min(row0 + rows_per_block, a.nrows); row += FG_WARPS*32) {
            a.dst[(p % a.n_used)*a.stride_channel_dst + (p / a.n_used)*a.stride_col_dst + row] = 0.0f;
        }
        return;
    }
    const int id = a.ids[(p % a.n_used) + (p / a.n_used)*a.ids_stride];
#define FG_CASE(MM) \
    case MM: \
        if constexpr (gate_up) { fg_gate_up_iq4xs_body<MM>(a, j, id); } else { fg_q5k_body<MM>(a, j, id); } \
        break;
    switch (m) {
        FG_CASE(1)
        FG_CASE(2)
        FG_CASE(3)
        FG_CASE(4)
        FG_CASE(5)
        FG_CASE(6)
        FG_CASE(7)
        FG_CASE(8)
    }
#undef FG_CASE
}

bool ggml_cuda_mmid_fgroup_enabled() {
    static const bool e = [] { const char * s = getenv("GGML_CUDA_MMID_FGROUP"); return s != nullptr && atoi(s) != 0; }();
    return e;
}

bool ggml_cuda_mmid_fgroup(ggml_backend_cuda_context & ctx, const ggml_tensor * src0, const ggml_tensor * src1, const ggml_tensor * ids,
                           ggml_tensor * dst, const ggml_tensor * gate, const ggml_glu_op glu_op, cudaStream_t stream) {
    const int64_t ncols = src0->ne[0], nrows = src0->ne[1];
    const int64_t n_used = dst->ne[1], n_tokens = dst->ne[2];
    if (src1->type != GGML_TYPE_F32 || dst->type != GGML_TYPE_F32 || src0->ne[3] != 1 || src1->ne[3] != 1) {
        return false;
    }
    if (n_tokens < 2 || n_tokens > 8 || n_used*n_tokens > 64 || ((uintptr_t) src1->data & 15) != 0) {
        return false;
    }
    if (src1->nb[0] != sizeof(float) || (src1->nb[1] & 15) != 0 || (src1->nb[2] & 15) != 0) {
        return false;
    }
    const bool gate_up = gate != nullptr;
    int rows_per_block;
    if (gate_up) {
        if (src0->type != GGML_TYPE_IQ4_XS || glu_op != GGML_GLU_OP_SWIGLU || ncols % 256 != 0) {
            return false;
        }
        rows_per_block = FG_WARPS*FG_GU_ROWS_PER_WARP;
    } else {
        const int64_t nsp = ncols / 64;
        if (src0->type != GGML_TYPE_Q5_K || ncols % 256 != 0 || nsp > 32 || (nsp & (nsp - 1)) != 0) {
            return false;
        }
        rows_per_block = FG_WARPS*FG_DN_STEPS*(32 / nsp);
    }

    const size_t ts = ggml_type_size(src0->type);
    const int n_pairs = n_used*n_tokens;
    ggml_cuda_pool_alloc<int32_t> job(ctx.pool(), (size_t) n_pairs*FG_JOB);

    fg_args a;
    a.w    = src0->data;
    a.gate = gate ? gate->data : nullptr;
    a.x    = (const float *) src1->data;
    a.ids  = (const int32_t *) ids->data;
    a.job  = job.get();
    a.dst  = (float *) dst->data;
    a.ncols = ncols;
    a.nrows = nrows;
    a.n_used = n_used;
    a.ids_stride = ids->nb[1] / ggml_type_size(ids->type);
    a.stride_row = src0->nb[1] / ts;
    a.stride_channel = src0->nb[2] / ts;
    a.x_nchannels = src1->ne[1];
    a.x_stride_channel = src1->nb[1] / sizeof(float);
    a.x_stride_col = src1->nb[2] / sizeof(float);
    a.stride_channel_dst = dst->nb[1] / sizeof(float);
    a.stride_col_dst = dst->nb[2] / sizeof(float);

    {
        const ggml_cuda_kernel_launch_params params(dim3(1, 1, 1), dim3(64, 1, 1), 0, stream);
        ggml_cuda_kernel_launch(fg_group_pairs, params, a.ids, job.get(), n_pairs, (int) n_used, a.ids_stride);
    }
    const dim3 grid((nrows + rows_per_block - 1) / rows_per_block, n_pairs, 1);
    const ggml_cuda_kernel_launch_params params(grid, dim3(32, FG_WARPS, 1), 0, stream);
    if (gate_up) {
        ggml_cuda_kernel_launch(fg_kernel<true>, params, a, rows_per_block);
    } else {
        ggml_cuda_kernel_launch(fg_kernel<false>, params, a, rows_per_block);
    }
    return true;
}
