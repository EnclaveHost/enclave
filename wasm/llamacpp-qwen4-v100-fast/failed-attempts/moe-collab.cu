// FAILED ATTEMPT (2026-12-16): in-block shared unpacking for the multi-token MoE kernel (was in mmvq.cu, GGML_CUDA_MOE_COLLAB=1).
// Correct (same draft acceptance), but slower in the model on a V100: 17.9 ms per round against 14.5 (draft 3) and
// 29.6 against 21.2 (draft 7). The unpack of IQ4_XS is only 6 __byte_perm per 8 weights, so sharing it saves little,
// while the runtime group size costs the unrolled, register-only loop of mul_mat_vec_q_moe.

// ---- MoE multi-token kernel with shared unpacking (GGML_CUDA_MOE_COLLAB=1) ---------------------------
// mul_mat_vec_q_moe gives every token a warp that reads and unpacks the weights of its expert on its own. In a
// speculative round neighbouring tokens select the same experts (4 tokens: about 20 different experts in 32
// selections, 8 tokens: about 31 in 64; with GGML_CUDA_MOE_ALIGN they sit in the same slot, i.e. the same block),
// the shared expert is the same for all of them, and for the 4/5 bit formats the unpacking is a large part of
// the work. Here the warps of a block whose tokens selected the same expert (up to 4) split the (row, K range)
// units of the block between them and each computes its units for all of those tokens: one unpack per unit
// instead of one per token. No extra launch and no idle block, unlike the grouped kernels below.
// The per token results are the same sums in a different order of addition.
#define MOE_COLLAB_MAX 4

template <ggml_type type, int c_rows_per_block, int NC, bool has_gate>
static __device__ __forceinline__ void moe_collab_body(
        const void * GGML_CUDA_RESTRICT vx, const void * GGML_CUDA_RESTRICT vgate, const block_q8_1 * const * y, const int rank,
        const int blocks_per_row_x, const int kbx_offset, const uint32_t stride_row_x, float * out, float * out_gate) {
    constexpr int qk  = ggml_cuda_type_traits<type>::qk;
    constexpr int qi  = ggml_cuda_type_traits<type>::qi;
    constexpr int vdr = get_vdr_mmvq(type);
    constexpr int warp_size = ggml_cuda_get_physical_warp_size();
    constexpr int blocks_per_iter = vdr * warp_size / qi;
    constexpr vec_dot_q_cuda_t vec_dot_q_cuda = get_vec_dot_q_cuda(type);

    const block_q8_1 * yl[NC];
#pragma unroll
    for (int m = 0; m < NC; ++m) {
        yl[m] = y[m];
    }
    float tmp[NC][c_rows_per_block] = {{0.0f}};
    [[maybe_unused]] float tmp_gate[NC][c_rows_per_block] = {{0.0f}};

    int unit = 0;
    for (int kbx = threadIdx.x / (qi/vdr); kbx < blocks_per_row_x; kbx += blocks_per_iter) {
        const int kby = kbx * (qk/QK8_1);
        const int kqs = vdr * (threadIdx.x % (qi/vdr));
#pragma unroll
        for (int i = 0; i < c_rows_per_block; ++i, ++unit) {
            if (NC > 1 && unit % NC != rank) {
                continue;
            }
#pragma unroll
            for (int m = 0; m < NC; ++m) {
                tmp[m][i] += vec_dot_q_cuda(vx, &yl[m][kby], kbx_offset + i*stride_row_x + kbx, kqs);
                if constexpr (has_gate) {
                    tmp_gate[m][i] += vec_dot_q_cuda(vgate, &yl[m][kby], kbx_offset + i*stride_row_x + kbx, kqs);
                }
            }
        }
    }
#pragma unroll
    for (int m = 0; m < NC; ++m) {
#pragma unroll
        for (int i = 0; i < c_rows_per_block; ++i) {
            const float v = warp_reduce_sum<warp_size>(tmp[m][i]);
            if (threadIdx.x == 0) {
                out[m*c_rows_per_block + i] = v;
            }
            if constexpr (has_gate) {
                const float vg = warp_reduce_sum<warp_size>(tmp_gate[m][i]);
                if (threadIdx.x == 0) {
                    out_gate[m*c_rows_per_block + i] = vg;
                }
            }
        }
    }
}

// Grid: (ceil(nrows_x / c_rows_per_block), n slots [+ 1 for the shared expert]). Block: (warp_size, ncols_dst <= 8).
template <ggml_type type, int c_rows_per_block, bool has_gate>
__launch_bounds__(8*ggml_cuda_get_physical_warp_size(), 1)
static __global__ void mul_mat_vec_q_moe_collab(
        const void * vx_ptr, const void * vy_ptr, const int32_t * ids_ptr, const ggml_cuda_mm_fusion_args_device fusion,
        float * dst_ptr,
        const uint32_t ncols_x, const uint3 nchannels_y, const uint32_t nrows_x,
        const uint32_t stride_row_x, const uint32_t stride_col_y, uint32_t stride_col_dst,
        const uint32_t stride_channel_x, const uint32_t stride_channel_y, const uint32_t stride_channel_dst,
        const uint32_t ncols_dst, const uint32_t ids_stride) {
    const void    * GGML_CUDA_RESTRICT vx  = vx_ptr;
    const void    * GGML_CUDA_RESTRICT vy  = vy_ptr;
    const int32_t * GGML_CUDA_RESTRICT ids = ids_ptr;
    float         * GGML_CUDA_RESTRICT dst = dst_ptr;

    constexpr int qk  = ggml_cuda_type_traits<type>::qk;
    constexpr int qi  = ggml_cuda_type_traits<type>::qi;
    constexpr int vdr = get_vdr_mmvq(type);
    constexpr int warp_size = ggml_cuda_get_physical_warp_size();
    constexpr int blocks_per_iter = vdr * warp_size / qi;

    __shared__ float part[8][2][MOE_COLLAB_MAX*c_rows_per_block]; // [warp][up, gate][member][row]

    const bool shared_expert = fusion.shared_up && blockIdx.y == gridDim.y - 1;
    const void * vgate = nullptr;
    if constexpr (has_gate) {
        vgate = shared_expert ? fusion.shared_gate : fusion.gate;
    }
    if (shared_expert) {
        vx = fusion.shared_up;
        dst = fusion.shared_dst;
        stride_col_dst = fusion.shared_stride_col_dst;
    }

    const int      token       = threadIdx.y;
    const int      row0        = c_rows_per_block*blockIdx.x;
    const int      blocks_per_row_x = ncols_x / qk;
    const uint32_t channel_dst = shared_expert ? 0 : blockIdx.y;
    const uint32_t channel_y   = fastmodulo(channel_dst, nchannels_y);

    ggml_cuda_pdl_sync();

    // the tokens of the block with the expert of this one, in sub groups of at most `cap`
    const int iters = (blocks_per_row_x + blocks_per_iter - 1) / blocks_per_iter;
    const int cap   = min(MOE_COLLAB_MAX, iters*c_rows_per_block);
    int32_t id = 0;
    int before = 0;
    if (!shared_expert) {
        id = ids[channel_dst + token*ids_stride];
        for (int t = 0; t < token; ++t) {
            before += ids[channel_dst + t*ids_stride] == id;
        }
    } else {
        before = token;
    }
    const int sub  = before / cap;
    const int rank = before % cap;
    int mem[MOE_COLLAB_MAX] = {token, token, token, token};
    int g = 0;
    if (id >= 0) {
        int seen = 0;
        for (int t = 0; t < (int) ncols_dst; ++t) {
            if (shared_expert || ids[channel_dst + t*ids_stride] == id) {
                if (seen / cap == sub && g < MOE_COLLAB_MAX) {
                    mem[g++] = t;
                }
                seen++;
            }
        }
    }

    const block_q8_1 * y[MOE_COLLAB_MAX];
#pragma unroll
    for (int m = 0; m < MOE_COLLAB_MAX; ++m) {
        y[m] = ((const block_q8_1 *) vy) + channel_y*stride_channel_y + mem[m]*stride_col_y;
    }
    const int kbx_offset = id*stride_channel_x + row0*stride_row_x;

    float * out      = part[token][0];
    float * out_gate = part[token][1];
    switch (g) {
        case 1: moe_collab_body<type, c_rows_per_block, 1, has_gate>(vx, vgate, y, rank, blocks_per_row_x, kbx_offset, stride_row_x, out, out_gate); break;
        case 2: moe_collab_body<type, c_rows_per_block, 2, has_gate>(vx, vgate, y, rank, blocks_per_row_x, kbx_offset, stride_row_x, out, out_gate); break;
        case 3: moe_collab_body<type, c_rows_per_block, 3, has_gate>(vx, vgate, y, rank, blocks_per_row_x, kbx_offset, stride_row_x, out, out_gate); break;
        case 4: moe_collab_body<type, c_rows_per_block, 4, has_gate>(vx, vgate, y, rank, blocks_per_row_x, kbx_offset, stride_row_x, out, out_gate); break;
        default: break;
    }
    ggml_cuda_pdl_lc();
    __syncthreads();

    if (threadIdx.x < c_rows_per_block && (c_rows_per_block == 1 || uint32_t(row0 + threadIdx.x) < nrows_x)) {
        float result = 0.0f;
        float gate_value = 0.0f;
        for (int k = 0; k < g; ++k) {
            result += part[mem[k]][0][rank*c_rows_per_block + threadIdx.x];
            if constexpr (has_gate) {
                gate_value += part[mem[k]][1][rank*c_rows_per_block + threadIdx.x];
            }
        }
        if constexpr (has_gate) {
            if (g > 0) {
                result = ggml_cuda_op_glu_single(fusion.glu_op, gate_value, result, fusion.glu_limit);
            }
        }
        dst[channel_dst*stride_channel_dst + token*stride_col_dst + row0 + threadIdx.x] = result;
    }
}

template <ggml_type type>
static constexpr bool moe_collab_type() {
    return type == GGML_TYPE_IQ4_XS || type == GGML_TYPE_Q5_K || type == GGML_TYPE_Q4_K || type == GGML_TYPE_Q6_K;
}

