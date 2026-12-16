File: /vm/nn2code/spill/eyesoff35/shielded35/ggml-shielded.cpp

Goal: use the new sh_link_gemm_paired() (shielded-tee.h) for MoE experts. Today the MUL_MAT_ID branch of sh_card_compute does one sh_link_gemm round trip per selected expert. With SHIELDED_EXPERT_BATCH=1 and a single token (T == 1), all selected experts of the node (at most 8, one row each) must go in ONE paired exchange. Everything else (T > 1, more than 8 experts, the env unset) keeps the existing per-expert loop.

1. cp -p ggml-shielded.cpp ggml-shielded.cpp.bak-b1

2. With a python heredoc, assert the anchor line
                    for (int64_t e = 0; e < E && local_ok; e++) {
occurs exactly once. Replace that one line with the block below followed by the modified loop header (the block ends with the new `for` line). Keep the indentation.

                    /* Batched expert exchange (SHIELDED_EXPERT_BATCH=1, one token): every
                     * selected expert contributes one row, each masked under its own
                     * expert's pad, and the whole node is ONE paired round trip. */
                    bool batched_done = false;
                    if (T == 1 && sh_env_int("SHIELDED_EXPERT_BATCH", 0) == 1) {
                        int sel[8]; int nsel = 0; bool can = true;
                        for (int64_t e = 0; e < E && can; e++) {
                            if (rows[(size_t)e].empty()) continue;
                            if (rows[(size_t)e].size() != 1 || nsel >= 8) { can = false; break; }
                            sel[nsel++] = (int)e;
                        }
                        const sh_state::entry *ents[8]; int nodes8[8];
                        for (int j = 0; j < nsel && can; j++) {
                            std::string ename = base; ename += "#e" + std::to_string(sel[j]);
                            auto it = s.weights.find(ename);
                            if (it == s.weights.end() || it->second.K != K || it->second.N != N) { can = false; break; }
                            ents[j] = &it->second; nodes8[j] = it->second.node;
                        }
                        if (can && nsel > 0) {
                            xf.resize((size_t)nsel * K);
                            xg.resize((size_t)nsel * K);
                            std::vector<std::vector<int64_t>> xts((size_t)nsel);
                            for (int j = 0; j < nsel; j++) {
                                const int64_t idx = rows[(size_t)sel[j]][0];
                                const int64_t it2 = idx / T, t = idx % T;
                                const float *src = (const float *)((char *)b->data + (size_t)(nb1 > 1 ? it2 % nb1 : 0) * b->nb[1] + (size_t)t * b->nb[2]);
                                float *xr = xf.data() + (size_t)j * K;
                                int64_t *gr = xg.data() + (size_t)j * K;
                                memcpy(xr, src, (size_t)K * sizeof(float));
                                bool wide = false;
                                if (!simd->encode_checked(xr, (size_t)K, ents[j]->act_scale, (float)SH_FV_X_LIMIT, gr)) {
                                    if (ents[j]->encode_limit <= (float)SH_FV_X_LIMIT ||
                                        !simd->encode_checked(xr, (size_t)K, ents[j]->act_scale, ents[j]->encode_limit, gr)) {
                                        fprintf(stderr, "[shielded] %s: nonfinite or unsupported activation range; aborting the graph\n", base);
                                        return GGML_STATUS_FAILED;
                                    }
                                    wide = true;
                                }
                                const size_t nout = ents[j]->site ? ents[j]->site->outliers.size() : 0;
                                xts[(size_t)j].resize(nout);
                                for (size_t c = 0; c < nout; c++) {
                                    const int64_t k = ents[j]->site->outliers[c];
                                    xts[(size_t)j][c] = gr[k];
                                    gr[k] = 0;
                                }
                                if (wide && !simd->values_within(gr, (size_t)K, SH_FV_X_LIMIT)) {
                                    fprintf(stderr, "[shielded] %s: unsupported non-outlier activation range; aborting the graph\n", base);
                                    return GGML_STATUS_FAILED;
                                }
                            }
                            std::vector<int64_t> y((size_t)nsel * N);
                            int64_t *yp[8];
                            for (int j = 0; j < nsel; j++) yp[j] = y.data() + (size_t)j * N;
                            const int rcb = sh_link_gemm_paired(s.link, nodes8, (size_t)nsel, xg.data(), yp);
                            if (rcb == SH_ERR_VERIFY) {
                                s.verify_fail++;
                                fprintf(stderr, "[shielded] %s: batched expert verify failure\n", base);
                                return GGML_STATUS_FAILED;
                            }
                            if (rcb != SH_OK) {
                                static bool told_b = false;
                                if (!told_b) { told_b = true; fprintf(stderr, "[shielded] %s: batched expert exchange failed (%s); using the per-expert path\n", base, sh_link_last_error(s.link)); }
                            } else {
                                for (int j = 0; j < nsel; j++) {
                                    int64_t *yr = y.data() + (size_t)j * N;
                                    const size_t nout = xts[(size_t)j].size();
                                    if (nout) simd->outlier_add(xts[(size_t)j].data(), ents[j]->out_cols.data(), (int)nout, N, yr);
                                    const int64_t idx = rows[(size_t)sel[j]][0];
                                    const int64_t i2 = idx / T, t = idx % T;
                                    float *drow = (float *)((char *)node->data + (size_t)i2 * node->nb[1] + (size_t)t * node->nb[2]);
                                    simd->descale(yr, ents[j]->inv.data(), (size_t)N, drow);
                                }
                                s.offloaded_nodes += (uint64_t)nsel; s.exchanges++;
                                s.macs += (uint64_t)nsel * (uint64_t)K * (uint64_t)N;
                                batched_done = true;
                            }
                        }
                    }
                    for (int64_t e = 0; e < E && local_ok && !batched_done; e++) {

3. Rebuild: make libggml-shielded.so GGML_SRC=/vm/nn2code/llama-src-new GGML_LIB=/vm/nn2code/llama-build-shared/bin > build-b1.log 2>&1; echo rc=$?
   If the compiler rejects a name in the new block, look at how the per-expert loop right below it does the same thing and adapt only that line. Do not change anything else.

Do not run any model. Reply in two sentences only after the tool results show rc=0.
