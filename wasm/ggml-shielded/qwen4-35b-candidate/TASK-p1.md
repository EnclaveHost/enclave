File: /vm/nn2code/spill/eyesoff35/shielded35/worker35/worker.cu (a private dev copy of the CUDA worker; never touch ~/Projects/enclave or ~/enclave-prod).

Goal: a "paired" FIELD_GEMM for MoE experts. Same frame as FIELD_GEMM, but the top bit of m is set: | n u32 | (m|0x80000000) u32 | node u32[n] | planes int8[3][m][K] | with m == n <= 8. Row i belongs to node i only. The reply is the DIAGONAL only: | y int32[N_0] of (row 0 x node 0) | y int32[N_1] of (row 1 x node 1) | ... It runs uncached (no captured graph), because the node combination changes on every call.

1. cp -p worker.cu worker.cu.bak-p1

2. With a python heredoc, assert each anchor occurs exactly once, then make both edits:

(a) Directly AFTER the line
        const uint32_t nn = rd_u32(p), m = rd_u32(p + 4);
(inside field_gemm) insert the line:
        if (m & 0x80000000u) { field_gemm_paired(p, n, nn, m & 0x7fffffffu, packed); return; }

(b) Directly BEFORE the comment line that contains
    /* The one-frame exchange: | n u32 | m u32 | node u32[n] | planes int8[3][m][K] |
insert this whole method (4-space class-member indentation, exactly as written):

    /* Paired FIELD_GEMM (MoE experts): n nodes, n rows, row i x node i only.
     * One upload, one fused kernel computing the n x n products into device
     * scratch, then the n diagonal rows copied to pinned host staging. Not
     * captured: the node combination is different on every call. int32 reply. */
    void field_gemm_paired(const uint8_t *p, size_t n, uint32_t nn, uint32_t m, bool packed) {
        if (packed) VIOLATE("paired FIELD_GEMM is int32 only");
        if (nn < 1 || nn > (uint32_t)GEMM_TAB_NODES || m != nn) VIOLATE("paired FIELD_GEMM wants 1..%d nodes and m == n, got n=%u m=%u", GEMM_TAB_NODES, nn, m);
        if (n < 8 + 4 * (size_t)nn) VIOLATE("truncated node list");
        Node *nds[GEMM_TAB_NODES];
        int64_t K = -1; size_t ybytes = 0, scratch = 0;
        for (uint32_t i = 0; i < nn; i++) {
            Node &nd = node_ok(rd_u32(p + 8 + 4 * i));
            if (K < 0) K = nd.K;
            if (nd.K != K) VIOLATE("paired FIELD_GEMM nodes disagree on K");
            if ((uint64_t)m > (uint64_t)nd.max_m) VIOLATE("m=%u outside [1,%d] for node %s", m, nd.max_m, nd.id.c_str());
            nds[i] = &nd;
            ybytes += (size_t)nd.N * 4;
            scratch += (size_t)m * nd.N * 4;
        }
        const size_t xbytes = (size_t)3 * m * K;
        if (n != 8 + 4 * (size_t)nn + xbytes)
            VIOLATE("paired FIELD_GEMM payload is %zu bytes, expected %zu", n, 8 + 4 * (size_t)nn + xbytes);
        if (p != h_in) VIOLATE("internal: FIELD_GEMM frame not in pinned staging");
        const uint8_t *planes = h_in + 8 + 4 * (size_t)nn;
        const auto t0 = std::chrono::steady_clock::now();
        {
            GpuTurn turn(sched, reserve, g_vram_budget);
            ensure_dx(xbytes);
            ensure_dy32(scratch);
            ensure_host_out(ybytes);
            out_in_ring = false;
            ck(cudaMemcpyAsync(d_x, planes, xbytes, cudaMemcpyHostToDevice, stream), "paired planes upload");
            const int8_t *Ws[GEMM_TAB_NODES]; uint8_t *Ys[GEMM_TAB_NODES]; int Ns[GEMM_TAB_NODES];
            size_t yoff = 0;
            for (uint32_t i = 0; i < nn; i++) {
                Ws[i] = nds[i]->w; Ns[i] = (int)nds[i]->N;
                Ys[i] = (uint8_t *)d_y32 + yoff;
                yoff += (size_t)m * nds[i]->N * 4;
            }
            gemm_launch_planned(gemm_plan(Ws, Ys, Ns, (int)nn, (int)m), (int)K, d_x, K, (long long)m * K, stream);
            size_t off = 0;
            for (uint32_t i = 0; i < nn; i++) {
                const size_t rowb = (size_t)Ns[i] * 4;
                ck(cudaMemcpyAsync(h_out + off, Ys[i] + (size_t)i * rowb, rowb, cudaMemcpyDeviceToHost, stream), "paired diagonal copy");
                off += rowb;
            }
            ck(cudaStreamSynchronize(stream), "paired exchange sync");
            resp_host = h_out;
        }
        gemm_ms += std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - t0).count();
        exchanges++;
        resp_ptr = (const void *)h_out;
        resp_len = ybytes;
    }

3. Build in the background so the tool timeout cannot kill it, then poll:
setsid nohup make > build-p1.log 2>&1 < /dev/null &
(then, in separate short bash calls, wait until `pgrep -f 'clang.*worker.cu'` prints nothing, and show `tail -5 build-p1.log; ls -la shielded-worker`)
If the compiler reports an error in the new method, fix only that (keep the behaviour described above) and rebuild.

Do not start the worker or run any model. Reply in two sentences only after the tool results show the build finished without errors.
