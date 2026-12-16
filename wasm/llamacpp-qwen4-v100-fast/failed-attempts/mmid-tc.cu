#include "mmid-tc.cuh"
#include "unary.cuh"

#include <chrono>
#include <cstring>

// Routed expert matmuls (MUL_MAT_ID) of a small batch on the Volta tensor cores, grouped by expert.
// GGML_CUDA_MMID_TC=1. IQ4_XS gate + up with SwiGLU ([2048 -> 512]) and Q5_K down ([512 -> 2048]), 2-8 tokens.
//
// The structure is that of the decode kernels of ninfer's Volta port (github.com/Neroued/ninfer, Apache-2.0,
// src/ops/moe/kernels/cuda/block_scaled/nvfp4/v100/h2048_i512_e256_k8.cu: grouped_gate_up_decode_v100 and
// grouped_down_decode_v100), adapted from its NVFP4 weights to the GGUF K-quant / IQ formats:
//  * the (token, slot) pairs are grouped by expert; a CUDA block of 128 threads works on 32 (gate/up) or 64 (down)
//    weight rows of one expert and on up to 8 pairs that selected it,
//  * every thread unpacks 32 weights of a K tile to FP16 into shared memory, the next tile's raw weights are loaded
//    before the barrier,
//  * mma.sync m8n8k4 (FP16 x FP16 -> FP32) multiplies the tile with the FP16 activations of the 8 pairs at once, so a
//    pair that shares its expert costs no unpack and no weight read,
//  * the gate/up kernel leaves swiglu(gate, up) in FP16 for the down kernel.
// The lane <-> matrix element mapping of m8n8k4 on Volta is taken from ninfer's volta_qpn_mma users unchanged.
//
// K order: weights and activations are stored in the order in which the quant formats pair their values, so that one
// byte of the weights unpacks to two neighbouring halves:
//   IQ4_XS, 32 values: position 2j <-> value j, 2j+1 <-> value 16+j (byte j holds both nibbles)
//   Q5_K, 64 values (two sub-blocks): position 32h + 2j <-> value 16h + j, +1 <-> value 32 + 16h + j
// Weights are rounded to FP16 after scaling, activations to FP16: not bit-identical to MMVQ (which rounds the
// activations to 8 bits), closer to the F32 reference.

#define TC_COLS   8  // pairs of one expert per block
#define TC_JOB    (1 + TC_COLS)
#define TC_H      2048
#define TC_I      512

static __device__ const float tc_kv_iq4nl[16] = { -127, -104, -83, -65, -49, -35, -22, -10, 1, 13, 25, 38, 53, 69, 89, 113 };

static __device__ __forceinline__ void tc_mma(float (&d)[8], unsigned a0, unsigned a1, unsigned b0, unsigned b1) {
    asm volatile("mma.sync.aligned.m8n8k4.row.col.f32.f16.f16.f32 "
                 "{%0,%1,%2,%3,%4,%5,%6,%7}, {%8,%9}, {%10,%11}, "
                 "{%0,%1,%2,%3,%4,%5,%6,%7};"
                 : "+f"(d[0]), "+f"(d[1]), "+f"(d[2]), "+f"(d[3]), "+f"(d[4]), "+f"(d[5]), "+f"(d[6]), "+f"(d[7])
                 : "r"(a0), "r"(a1), "r"(b0), "r"(b1));
}

// One thread per pair p = slot + token*n_used. job[p*TC_JOB] = number of pairs in the group that p leads (they follow),
// 0 if an earlier pair leads, -1 for a negative id. Also clears the per-pair maxima of the hidden activations.
static __global__ void tc_group_pairs(const int32_t * ids, int32_t * job, unsigned * hmax, const int n_pairs, const int n_used, const int ids_stride) {
    ggml_cuda_pdl_lc();
    const int p = min((int) threadIdx.x, n_pairs - 1); // threads beyond the pairs repeat the last one: all reach the barrier
    ggml_cuda_pdl_sync();
    hmax[p] = 0;
    __shared__ int s_ids[64];
    s_ids[p] = ids[(p % n_used) + (p / n_used)*ids_stride];
    __syncthreads();
    auto id_of = [&](const int q) { return s_ids[q]; };
    const int32_t id = id_of(p);
    int32_t * j = job + p*TC_JOB;
    if (id < 0) {
        j[0] = -1;
        return;
    }
    int rank = 0;
    for (int q = 0; q < p; q++) {
        rank += id_of(q) == id;
    }
    if (rank % TC_COLS != 0) {
        j[0] = 0;
        return;
    }
    int n = 0;
    for (int q = p; q < n_pairs && n < TC_COLS; q++) {
        if (id_of(q) == id) {
            j[1 + n++] = q;
        }
    }
    j[0] = n;
}

// x [TC_H, T] F32 -> FP16 in the IQ4_XS K order, divided by a power of two per token so that it cannot overflow.
// One block of 256 threads per token.
static __global__ void tc_prep_x(const float * x, const int64_t stride_x, uint16_t * x16, float * xscale) {
    ggml_cuda_pdl_lc();
    const int t   = blockIdx.x;
    const int tid = threadIdx.x;
    ggml_cuda_pdl_sync();
    const float * xt = x + t*stride_x;
    __shared__ float s_max[8];
    float m = 0.0f;
    for (int i = tid; i < TC_H; i += 256) {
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
    // the power of two above the maximum (1 for an all-zero or non-finite vector)
    int e = 0;
    const float fr = frexpf(m, &e);
    const float scale = (m > 0.0f && m < 3.0e38f && fr == fr) ? ldexpf(1.0f, e) : 1.0f;
    const float inv   = 1.0f / scale;
    if (tid == 0) {
        xscale[t] = scale;
    }
    half * dst = (half *) x16 + (int64_t) t*TC_H;
    for (int i = tid; i < TC_H; i += 256) {
        const int sb = i / 32;
        const int l  = i % 32;
        dst[32*sb + 2*(l % 16) + l / 16] = __float2half(xt[i]*inv);
    }
}

struct tc_args {
    const uint8_t * w;        // gate/up: the up matrix; down: the matrix
    const uint8_t * w_gate;   // gate/up only
    const int32_t * ids;
    const int32_t * job;
    const uint16_t * x16;     // gate/up: [T][TC_H]
    const float *   xscale;
    uint16_t *      hid16;    // [n_pairs][TC_I] in the Q5_K K order
    unsigned *      hmax;     // [n_pairs] bits of the largest |hidden|
    const float *   hid_f32;  // down: the F32 hidden activations, for the fallback
    float *         dst;
    int64_t         row_bytes;     // bytes of one weight row
    int64_t         expert_bytes;  // bytes of one expert
    int n_used, ids_stride;
    int64_t hid_stride_channel, hid_stride_col; // F32 hidden: floats per slot / per token
    int64_t stride_channel_dst, stride_col_dst;
};

// ---- gate + up, IQ4_XS ---------------------------------------------------------------------------------------------
// Block: 128 threads, 16 gate rows and 16 up rows of one expert, 16 K tiles of 128. Grid: n_pairs * 32.
#define TC_GU_BK     128
#define TC_GU_STRIDE (TC_GU_BK + 8) // halves per row in shared memory: 16 byte aligned and free of bank conflicts

__launch_bounds__(128, 8)
static __global__ void tc_gate_up_iq4xs(const tc_args a) {
#if __CUDA_ARCH__ >= 700
    ggml_cuda_pdl_lc();
    constexpr int RowTiles = TC_I / 16;
    constexpr int kTiles   = TC_H / TC_GU_BK;
    const int work = blockIdx.x;
    const int p    = work / RowTiles;
    const int row_tile = work % RowTiles;
    ggml_cuda_pdl_sync();
    const int32_t * j = a.job + p*TC_JOB;
    const int count = j[0];
    if (count == 0) {
        return;
    }
    const int tid  = threadIdx.x;
    if (count < 0) {
        // skipped expert: zero rows
        if (tid < 16) {
            a.dst[(p % a.n_used)*a.stride_channel_dst + (p / a.n_used)*a.stride_col_dst + row_tile*16 + tid] = 0.0f;
            // its hidden halves stay unread: the down kernel skips the pair as well
        }
        return;
    }
    const int lane = tid & 31;
    const int warp = tid >> 5;
    const int qp   = (lane >> 2) & 3;
    const int r    = (lane & 3) + ((lane >> 4) << 2);
    const int load_row = tid >> 2; // 0..31: 0..15 gate rows, 16..31 up rows
    const int load_col = tid & 3;  // 32-value sub-block of the tile

    union alignas(16) {
        half  w_s[32 * TC_GU_STRIDE];
        float partial[4][TC_COLS * 32];
    } __shared__ smem;
    __shared__ half2 s_lut[256];
    __shared__ int   s_pair[TC_COLS];
    __shared__ int   s_token[TC_COLS];
    __shared__ float s_scale[TC_COLS];

    // byte -> the two table values of its nibbles
    for (int e = tid; e < 256; e += 128) {
        s_lut[e] = __floats2half2_rn(tc_kv_iq4nl[e & 15], tc_kv_iq4nl[e >> 4]);
    }
    if (tid < TC_COLS) {
        const int q = tid < count ? j[1 + tid] : -1;
        s_pair[tid]  = q;
        s_token[tid] = q >= 0 ? q / a.n_used : 0;
        s_scale[tid] = q >= 0 ? a.xscale[q / a.n_used] : 0.0f;
    }

    const int expert = a.ids[(p % a.n_used) + (p / a.n_used)*a.ids_stride];
    const int g_row  = row_tile*16 + (load_row & 15);
    const uint8_t * w_row = (load_row < 16 ? a.w_gate : a.w) + (int64_t) expert*a.expert_bytes + (int64_t) g_row*a.row_bytes;

    // raw weights of one 32-value sub-block: header (d, scales_h | scales_l) and 16 bytes of nibbles
    struct raw_t { uint32_t h0, h1, q[4]; };
    auto load_w = [&](const int kt, raw_t & rw) {
        const int sb = kt*4 + load_col;
        const uint8_t * b = w_row + (sb >> 3)*sizeof(block_iq4_xs);
        rw.h0 = *(const uint32_t *) b;
        rw.h1 = *(const uint32_t *) (b + 4);
        const uint32_t * qs = (const uint32_t *) (b + 8 + 16*(sb & 7));
        rw.q[0] = qs[0];
        rw.q[1] = qs[1];
        rw.q[2] = qs[2];
        rw.q[3] = qs[3];
    };
    auto decode = [&](const int kt, const raw_t & rw, half * dst) {
        const int ib = (kt*4 + load_col) & 7;
        const int ls = ((rw.h1 >> (8*(ib/2) + 4*(ib%2))) & 0xf) | ((((rw.h0 >> 16) >> (2*ib)) & 3) << 4);
        // (no address of rw is taken anywhere: it has to stay in registers)
        const half2 sc = __float2half2_rn(__half2float(__ushort_as_half((unsigned short) (rw.h0 & 0xffff))) * (float) (ls - 32));
#pragma unroll
        for (int v = 0; v < 4; v++) {
            __align__(16) half2 h[4];
#pragma unroll
            for (int b = 0; b < 4; b++) {
                h[b] = __hmul2(s_lut[(rw.q[v] >> (8*b)) & 255], sc);
            }
            *(uint4 *) (dst + 8*v) = *(const uint4 *) h;
        }
    };

    raw_t rw;
    load_w(0, rw);
    __syncthreads();

    const uint4 * x_tok = r < count ? (const uint4 *) a.x16 + (int64_t) s_token[r]*(TC_H / 8) : nullptr;
    const int wr = qp*8 + r;

    float c[8] = {};
    for (int kt = 0; kt < kTiles; ++kt) {
        decode(kt, rw, smem.w_s + load_row*TC_GU_STRIDE + load_col*32);
        __syncthreads();

        if (kt + 1 < kTiles) {
            load_w(kt + 1, rw);
        }
        const int k_base = warp*32;
        const int x_base = kt*16 + warp*4;
#pragma unroll
        for (int s = 0; s < 4; ++s) {
            const uint4 bv = *(const uint4 *) (smem.w_s + wr*TC_GU_STRIDE + k_base + s*8);
            const uint4 av = x_tok ? x_tok[x_base + s] : make_uint4(0, 0, 0, 0);
            tc_mma(c, av.x, av.y, bv.x, bv.y);
            tc_mma(c, av.z, av.w, bv.z, bv.w);
        }
        __syncthreads();
    }

#pragma unroll
    for (int i = 0; i < 8; ++i) {
        const int tok_idx = (i & 2) | ((lane & 16) ? 4 : 0) | (lane & 1);
        const int col_idx = (i & 1) | (lane & 2) | ((i >> 2) << 2);
        smem.partial[warp][tok_idx*32 + qp*8 + col_idx] = c[i];
    }
    __syncthreads();

    if (tid < count*16) {
        const int col    = tid >> 4;
        const int row_in = tid & 15;
        const int out_r  = row_tile*16 + row_in;
        float gate_val = 0.0f, up_val = 0.0f;
#pragma unroll
        for (int w = 0; w < 4; ++w) {
            gate_val += smem.partial[w][col*32 + row_in];
            up_val   += smem.partial[w][col*32 + row_in + 16];
        }
        gate_val *= s_scale[col];
        up_val   *= s_scale[col];
        const float prod = ggml_cuda_op_silu_single(gate_val) * up_val;
        const int   q    = s_pair[col];
        a.dst[(q % a.n_used)*a.stride_channel_dst + (q / a.n_used)*a.stride_col_dst + out_r] = prod;
        // the same value in FP16 at its place in the K order of the down matrix
        const int P = out_r / 64, rem = out_r % 64;
        const int l = rem % 32;
        ((half *) a.hid16)[(int64_t) q*TC_I + 64*P + 32*(l / 16) + 2*(l % 16) + rem / 32] = __float2half(prod);
        unsigned umax = __float_as_uint(prod) & 0x7fffffffu;
        // 16 threads of one column are half a warp
        const unsigned half_mask = (lane < 16) ? 0x0000ffffu : 0xffff0000u;
#pragma unroll
        for (int off = 8; off > 0; off >>= 1) {
            umax = max(umax, __shfl_down_sync(half_mask, umax, off, 16));
        }
        if (row_in == 0) {
            atomicMax(a.hmax + q, umax);
        }
    }
#else
    GGML_UNUSED(a);
    NO_DEVICE_CODE;
#endif
}

// ---- down, Q5_K ----------------------------------------------------------------------------------------------------
// Block: 128 threads, 64 rows of one expert, 8 K tiles of 64 (one pair of sub-blocks). Grid: n_pairs * 32.
#define TC_DN_BM     64
#define TC_DN_BK     64
#define TC_DN_STRIDE (TC_DN_BK + 8)

// scale and minimum of sub-block is (0..7) from the 12 scale bytes of a K-quant block
static __device__ __forceinline__ void tc_k4_scale_min(const uint8_t * sc, const int is, int & s, int & m) {
    if (is < 4) {
        s = sc[is] & 63;
        m = sc[is + 4] & 63;
    } else {
        s = (sc[is + 4] & 0xF) | ((sc[is - 4] >> 6) << 4);
        m = (sc[is + 4] >> 4)  | ((sc[is]     >> 6) << 4);
    }
}

// one row against one F32 vector, the plain way: for a pair whose FP16 hidden values would overflow
static __device__ __noinline__ float tc_q5k_row_dot_f32(const uint8_t * row, const float * x) {
    float sum = 0.0f;
    for (int sbk = 0; sbk < TC_I / 256; sbk++) {
        const uint8_t * b = row + sbk*sizeof(block_q5_K);
        const float d    = __half2float(*(const half *) b);
        const float dmin = __half2float(*(const half *) (b + 2));
        const uint8_t * sc = b + 4;
        const uint8_t * qh = b + 16;
        const uint8_t * qs = b + 48;
        for (int is = 0; is < 8; is++) {
            int s, m;
            tc_k4_scale_min(sc, is, s, m);
            const float ds = d*s, dm = dmin*m;
            for (int l = 0; l < 32; l++) {
                const int q = ((is & 1) ? (qs[32*(is/2) + l] >> 4) : (qs[32*(is/2) + l] & 15)) + (((qh[l] >> is) & 1) << 4);
                sum += (ds*q - dm) * x[sbk*256 + is*32 + l];
            }
        }
    }
    return sum;
}

__launch_bounds__(128, 8)
static __global__ void tc_down_q5k(const tc_args a) {
#if __CUDA_ARCH__ >= 700
    ggml_cuda_pdl_lc();
    constexpr int RowTiles = TC_H / TC_DN_BM;
    constexpr int kTiles   = TC_I / TC_DN_BK;
    const int work = blockIdx.x;
    const int p    = work / RowTiles;
    const int row_tile = work % RowTiles;
    ggml_cuda_pdl_sync();
    const int32_t * j = a.job + p*TC_JOB;
    const int count = j[0];
    if (count == 0) {
        return;
    }
    const int tid = threadIdx.x;
    if (count < 0) {
        if (tid < TC_DN_BM) {
            a.dst[(p % a.n_used)*a.stride_channel_dst + (p / a.n_used)*a.stride_col_dst + row_tile*TC_DN_BM + tid] = 0.0f;
        }
        return;
    }
    const int lane   = tid & 31;
    const int warp   = tid >> 5;
    const int warp_m = warp & 1;  // rows 0..31 / 32..63
    const int warp_k = warp >> 1; // K 0..31 / 32..63 of the tile
    const int qp     = (lane >> 2) & 3;
    const int r      = (lane & 3) + ((lane >> 4) << 2);
    const int load_row = tid >> 1; // 0..63
    const int load_col = tid & 1;  // half of the pair of sub-blocks: values 0..15 or 16..31 of both

    union alignas(16) {
        half  w_s[TC_DN_BM * TC_DN_STRIDE];
        float partial[2][TC_COLS * TC_DN_BM];
    } __shared__ smem;
    __shared__ half2   s_lut[256];
    __shared__ half2   s_hi[4];
    __shared__ int     s_pair[TC_COLS];
    __shared__ uint8_t s_fb[TC_COLS];

    for (int e = tid; e < 256; e += 128) {
        s_lut[e] = __floats2half2_rn((float) (e & 15), (float) (e >> 4));
    }
    if (tid < 4) {
        s_hi[tid] = __floats2half2_rn((tid & 1) ? 16.0f : 0.0f, (tid & 2) ? 16.0f : 0.0f);
    }
    if (tid < TC_COLS) {
        const int q = tid < count ? j[1 + tid] : -1;
        s_pair[tid] = q;
        // FP16 holds the hidden values only below 32768 (and NaN / inf must not go through the tensor cores)
        s_fb[tid]   = q >= 0 && a.hmax[q] >= 0x47000000u ? 1 : 0;
    }

    const int expert = a.ids[(p % a.n_used) + (p / a.n_used)*a.ids_stride];
    const int g_row  = row_tile*TC_DN_BM + load_row;
    const uint8_t * w_row = a.w + (int64_t) expert*a.expert_bytes + (int64_t) g_row*a.row_bytes;

    struct raw_t { uint32_t h[4], ql[4], qh[4]; };
    auto load_w = [&](const int kt, raw_t & rw) {
        const uint8_t * b = w_row + (kt >> 2)*sizeof(block_q5_K);
        const uint32_t * hp = (const uint32_t *) b;
        rw.h[0] = hp[0];
        rw.h[1] = hp[1];
        rw.h[2] = hp[2];
        rw.h[3] = hp[3];
        const uint32_t * qh = (const uint32_t *) (b + 16 + 16*load_col);
        const uint32_t * ql = (const uint32_t *) (b + 48 + 32*(kt & 3) + 16*load_col);
#pragma unroll
        for (int v = 0; v < 4; v++) {
            rw.ql[v] = ql[v];
            rw.qh[v] = qh[v];
        }
    };
    auto decode = [&](const int kt, const raw_t & rw, half * dst) {
        const int is0 = 2*(kt & 3);
        // the 12 scale bytes are rw.h[1..3]; no address of rw is taken: it has to stay in registers
        auto sb = [&](const int i) { return (int) ((rw.h[1 + (i >> 2)] >> (8*(i & 3))) & 255); };
        auto scale_min = [&](const int is, int & s, int & m) {
            if (is < 4) {
                s = sb(is) & 63;
                m = sb(is + 4) & 63;
            } else {
                s = (sb(is + 4) & 0xF) | ((sb(is - 4) >> 6) << 4);
                m = (sb(is + 4) >> 4)  | ((sb(is)     >> 6) << 4);
            }
        };
        int s0, m0, s1, m1;
        scale_min(is0,     s0, m0);
        scale_min(is0 + 1, s1, m1);
        const float d    = __half2float(__ushort_as_half((unsigned short) (rw.h[0] & 0xffff)));
        const float dmin = __half2float(__ushort_as_half((unsigned short) (rw.h[0] >> 16)));
        const half2 sc = __floats2half2_rn(d*s0, d*s1);
        const half2 mn = __floats2half2_rn(-dmin*m0, -dmin*m1);
#pragma unroll
        for (int v = 0; v < 4; v++) {
            __align__(16) half2 h[4];
#pragma unroll
            for (int b = 0; b < 4; b++) {
                const half2 q = __hadd2(s_lut[(rw.ql[v] >> (8*b)) & 255], s_hi[(rw.qh[v] >> (8*b + is0)) & 3]);
                h[b] = __hfma2(q, sc, mn);
            }
            *(uint4 *) (dst + 8*v) = *(const uint4 *) h;
        }
    };

    raw_t rw;
    load_w(0, rw);
    __syncthreads();

    const uint4 * a_tok = r < count && s_fb[r] == 0 ? (const uint4 *) a.hid16 + (int64_t) s_pair[r]*(TC_I / 8) : nullptr;
    const int wr = warp_m*32 + qp*8 + r;

    float c[8] = {};
    for (int kt = 0; kt < kTiles; ++kt) {
        decode(kt, rw, smem.w_s + load_row*TC_DN_STRIDE + load_col*32);
        __syncthreads();

        if (kt + 1 < kTiles) {
            load_w(kt + 1, rw);
        }
        const int k_base = warp_k*32;
        const int a_vec0 = kt*8 + warp_k*4;
#pragma unroll
        for (int s = 0; s < 4; ++s) {
            const uint4 bv = *(const uint4 *) (smem.w_s + wr*TC_DN_STRIDE + k_base + s*8);
            const uint4 av = a_tok ? a_tok[a_vec0 + s] : make_uint4(0, 0, 0, 0);
            tc_mma(c, av.x, av.y, bv.x, bv.y);
            tc_mma(c, av.z, av.w, bv.z, bv.w);
        }
        __syncthreads();
    }

#pragma unroll
    for (int i = 0; i < 8; ++i) {
        const int tok_idx = (i & 2) | ((lane & 16) ? 4 : 0) | (lane & 1);
        const int col_idx = (i & 1) | (lane & 2) | ((i >> 2) << 2);
        smem.partial[warp_k][tok_idx*TC_DN_BM + warp_m*32 + qp*8 + col_idx] = c[i];
    }
    __syncthreads();

    for (int e = tid; e < count*TC_DN_BM; e += 128) {
        const int col    = e >> 6;
        const int row_in = e & 63;
        const int out_r  = row_tile*TC_DN_BM + row_in;
        const int q      = s_pair[col];
        float val;
        if (s_fb[col] != 0) {
            const uint8_t * row = a.w + (int64_t) expert*a.expert_bytes + (int64_t) out_r*a.row_bytes;
            val = tc_q5k_row_dot_f32(row, a.hid_f32 + (q % a.n_used)*a.hid_stride_channel + (q / a.n_used)*a.hid_stride_col);
        } else {
            val = smem.partial[0][e] + smem.partial[1][e];
        }
        a.dst[(q % a.n_used)*a.stride_channel_dst + (q / a.n_used)*a.stride_col_dst + out_r] = val;
    }
#else
    GGML_UNUSED(a);
    NO_DEVICE_CODE;
#endif
}

// ---- host ----------------------------------------------------------------------------------------------------------

bool ggml_cuda_mmid_tc_enabled() {
    static const bool e = [] { const char * s = getenv("GGML_CUDA_MMID_TC"); return s != nullptr && atoi(s) != 0; }();
    return e;
}

static bool tc_shapes_ok(const ggml_tensor * src0, const ggml_tensor * src1, const ggml_tensor * ids, const ggml_tensor * dst) {
    const int64_t n_used = dst->ne[1], T = dst->ne[2];
    return src1->type == GGML_TYPE_F32 && dst->type == GGML_TYPE_F32 && ids->type == GGML_TYPE_I32 &&
        src0->ne[3] == 1 && src1->ne[3] == 1 && T >= 2 && T <= 8 && n_used >= 1 && n_used*T <= 64 &&
        src1->nb[0] == sizeof(float) && dst->nb[0] == sizeof(float) && src0->nb[0] == ggml_type_size(src0->type) &&
        src0->nb[1] == (size_t) (src0->ne[0] / ggml_blck_size(src0->type)) * ggml_type_size(src0->type);
}

bool ggml_cuda_mmid_tc(ggml_backend_cuda_context & ctx, const ggml_tensor * src0, const ggml_tensor * src1, const ggml_tensor * ids,
                       ggml_tensor * dst, const ggml_tensor * gate, const ggml_glu_op glu_op, cudaStream_t stream) {
    const int cc = ggml_cuda_info().devices[ggml_cuda_get_device()].cc;
    if (cc < 700 || !tc_shapes_ok(src0, src1, ids, dst)) {
        return false;
    }
    const int n_used  = dst->ne[1];
    const int T       = dst->ne[2];
    const int n_pairs = n_used*T;
    auto & slot = ctx.mmid_tc;

    // TEMPTIME
    static const bool tm = getenv("GGML_CUDA_MMID_TC_TIME") != nullptr;
    static double tacc[4] = {}; static long tn = 0;
    auto tnow = [] { return std::chrono::duration<double, std::micro>(std::chrono::steady_clock::now().time_since_epoch()).count(); };
    double tlast = 0; if (tm) { CUDA_CHECK(cudaStreamSynchronize(stream)); tlast = tnow(); }
    int tk = 0;
    auto tick = [&](int k) { if (tm) { CUDA_CHECK(cudaStreamSynchronize(stream)); const double t1 = tnow(); tacc[k] += t1 - tlast; tlast = t1; } GGML_UNUSED(tk); };
    static const bool carveout = [] {
        // 8 blocks of about 10 KB of shared memory per SM: ask for the large shared memory configuration
        (void) cudaFuncSetAttribute(tc_gate_up_iq4xs, cudaFuncAttributePreferredSharedMemoryCarveout, cudaSharedmemCarveoutMaxShared);
        (void) cudaFuncSetAttribute(tc_down_q5k,      cudaFuncAttributePreferredSharedMemoryCarveout, cudaSharedmemCarveoutMaxShared);
        if (getenv("GGML_CUDA_MMID_TC_TIME")) {
            for (int k = 0; k < 2; k++) {
                cudaFuncAttributes at; int nb = 0;
                if (k == 0) { cudaFuncGetAttributes(&at, tc_gate_up_iq4xs); cudaOccupancyMaxActiveBlocksPerMultiprocessor(&nb, tc_gate_up_iq4xs, 128, 0); }
                else        { cudaFuncGetAttributes(&at, tc_down_q5k);      cudaOccupancyMaxActiveBlocksPerMultiprocessor(&nb, tc_down_q5k, 128, 0); }
                fprintf(stderr, "MMIDTC kernel %d: regs %d, shared %zu B, blocks per SM %d\n", k, at.numRegs, at.sharedSizeBytes, nb);
            }
        }
        return true;
    }();
    GGML_UNUSED(carveout);
    tc_args a = {};
    a.ids        = (const int32_t *) ids->data;
    a.dst        = (float *) dst->data;
    a.row_bytes    = src0->nb[1];
    a.expert_bytes = src0->nb[2];
    a.n_used     = n_used;
    a.ids_stride = ids->nb[1] / sizeof(int32_t);
    a.stride_channel_dst = dst->nb[1] / sizeof(float);
    a.stride_col_dst     = dst->nb[2] / sizeof(float);

    if (gate != nullptr) {
        // gate + up: x [2048, 1, T]
        if (src0->type != GGML_TYPE_IQ4_XS || gate->type != GGML_TYPE_IQ4_XS || glu_op != GGML_GLU_OP_SWIGLU ||
                src0->ne[0] != TC_H || src0->ne[1] != TC_I || src1->ne[0] != TC_H || src1->ne[1] != 1 || src1->ne[2] != T ||
                gate->nb[1] != src0->nb[1] || gate->nb[2] != src0->nb[2] || dst->ne[0] != TC_I) {
            return false;
        }
        if (slot.job == nullptr) {
            CUDA_CHECK(cudaMalloc((void **) &slot.job,    64*TC_JOB*sizeof(int32_t)));
            CUDA_CHECK(cudaMalloc((void **) &slot.x16,    8*TC_H*sizeof(uint16_t)));
            CUDA_CHECK(cudaMalloc((void **) &slot.xscale, 8*sizeof(float)));
            CUDA_CHECK(cudaMalloc((void **) &slot.hid16,  64*TC_I*sizeof(uint16_t)));
            CUDA_CHECK(cudaMalloc((void **) &slot.hmax,   64*sizeof(unsigned)));
        }
        a.w      = (const uint8_t *) src0->data;
        a.w_gate = (const uint8_t *) gate->data;
        a.job    = slot.job;
        a.x16    = slot.x16;
        a.xscale = slot.xscale;
        a.hid16  = slot.hid16;
        a.hmax   = slot.hmax;
        ggml_cuda_kernel_launch(tc_group_pairs, ggml_cuda_kernel_launch_params(dim3(1, 1, 1), dim3(64, 1, 1), 0, stream),
            a.ids, slot.job, slot.hmax, n_pairs, n_used, a.ids_stride);
        tick(0);
        ggml_cuda_kernel_launch(tc_prep_x, ggml_cuda_kernel_launch_params(dim3(T, 1, 1), dim3(256, 1, 1), 0, stream),
            (const float *) src1->data, (int64_t) (src1->nb[2] / sizeof(float)), slot.x16, slot.xscale);
        tick(1);
        ggml_cuda_kernel_launch(tc_gate_up_iq4xs, ggml_cuda_kernel_launch_params(dim3(n_pairs*(TC_I / 16), 1, 1), dim3(128, 1, 1), 0, stream), a);
        tick(2);
        slot.ids    = ids->data;
        slot.hidden = dst->data;
        slot.n_pairs = n_pairs;
        slot.valid  = true;
        return true;
    }

    // down: the hidden activations [512, n_used, T] of the gate/up call just before, whose FP16 copy and groups wait in the slot
    if (src0->type != GGML_TYPE_Q5_K || src0->ne[0] != TC_I || src0->ne[1] != TC_H || src1->ne[0] != TC_I || src1->ne[1] != n_used ||
            src1->ne[2] != T || dst->ne[0] != TC_H || !slot.valid || slot.ids != ids->data || slot.hidden != src1->data || slot.n_pairs != n_pairs) {
        return false;
    }
    slot.valid = false;
    a.w       = (const uint8_t *) src0->data;
    a.job     = slot.job;
    a.hid16   = slot.hid16;
    a.hmax    = slot.hmax;
    a.hid_f32 = (const float *) src1->data;
    a.hid_stride_channel = src1->nb[1] / sizeof(float);
    a.hid_stride_col     = src1->nb[2] / sizeof(float);
    ggml_cuda_kernel_launch(tc_down_q5k, ggml_cuda_kernel_launch_params(dim3(n_pairs*(TC_H / TC_DN_BM), 1, 1), dim3(128, 1, 1), 0, stream), a);
    tick(3);
    if (tm && ++tn % 4000 == 0) {
        fprintf(stderr, "MMIDTC time T=%d: group %.1f prep %.1f gate_up %.1f down %.1f us\n", T, tacc[0]/tn, tacc[1]/tn, tacc[2]/tn, tacc[3]/tn);
    }
    return true;
}
