File: /vm/nn2code/spill/eyesoff35/shielded35/shielded-tee.c and shielded-tee.h

Goal: the client half of the paired (MoE expert) exchange. The dev worker now accepts a FIELD_GEMM frame whose m has the top bit set: n nodes, n rows, row i is multiplied by node i only, and the int32 reply is | y[N_0] | y[N_1] | ... (the diagonal). Each row is masked with a pad of ITS OWN node's group.

1. cp -p shielded-tee.c shielded-tee.c.bak-c1 ; cp -p shielded-tee.h shielded-tee.h.bak-c1

2. shielded-tee.h: directly AFTER the declaration that starts with `int sh_link_gemm(sh_link *l, const int *nodes, size_t n_nodes,` and its continuation line ending in `int64_t **y_out);`, insert:

/* MoE experts: n <= 8 nodes of n DIFFERENT groups (one common K), one plaintext
 * activation row per node: x_field is (n,K), y_out[i] receives (1,N_i). Row i is
 * masked under a pad of node i's own group, one round trip for all of them.
 * Needs a worker that understands the paired FIELD_GEMM (top bit of m). */
int sh_link_gemm_paired(sh_link *l, const int *nodes, size_t n,
                        const int64_t *x_field, int64_t **y_out);

3. shielded-tee.c: directly BEFORE the line `static int sh_link_gemm_stride_one(sh_link *l, const int *nodes, size_t n_nodes,` that is a DEFINITION (the second occurrence in the file, the one followed by a function body; the first occurrence near line 2996 is only a forward declaration ending in `;`), insert this function exactly:

int sh_link_gemm_paired(sh_link *l, const int *nodes, size_t n,
                        const int64_t *x_field, int64_t **y_out) {
    if (!l || !nodes || !x_field || !y_out) return SH_ERR_PROTO;
    if (sh_integrity_failed(l)) {
        snprintf(l->err, sizeof l->err, "link retired after verification failure; recreate trusted state");
        return SH_ERR_VERIFY;
    }
    if (!n) return SH_OK;
    if (n > 8) { snprintf(l->err, sizeof l->err, "paired exchange takes at most 8 nodes"); return SH_ERR_PROTO; }
    if (l->dealt) { snprintf(l->err, sizeof l->err, "paired exchange does not support dealt pads"); return SH_ERR_PROTO; }
    sh_group *gs[8]; const int32_t *rp[8]; const int32_t *up[8]; int took[8] = {0};
    size_t ulen_max = 0, want = 0;
    for (size_t i = 0; i < n; i++) {
        if (nodes[i] < 0 || (size_t)nodes[i] >= l->n_nodes || !y_out[i]) return SH_ERR_PROTO;
        gs[i] = &l->groups[l->nodes[nodes[i]].group];
        if (gs[i]->K != gs[0]->K || (int)n > gs[i]->max_m) { snprintf(l->err, sizeof l->err, "paired nodes disagree on K or exceed max_m"); return SH_ERR_PROTO; }
        for (size_t j = 0; j < i; j++)
            if (gs[j] == gs[i]) { snprintf(l->err, sizeof l->err, "paired nodes must be in different groups"); return SH_ERR_PROTO; }
        if ((size_t)gs[i]->u_len > ulen_max) ulen_max = (size_t)gs[i]->u_len;
        want += (size_t)l->nodes[nodes[i]].N * 4;
    }
    const int64_t K = gs[0]->K;
    if (!l->simd->values_within(x_field, n * (size_t)K, SH_FV_X_LIMIT)) {
        snprintf(l->err, sizeof l->err, "activation outside the supported integer range; abort the request");
        return SH_ERR_VERIFY;
    }
    int rc;
    if ((rc = ensure((void **)&l->planes,  &l->planes_cap,  (size_t)3 * n * K)) != SH_OK) return rc;
    if ((rc = ensure((void **)&l->hdr,     &l->hdr_cap,     8 + 4 * n)) != SH_OK) return rc;
    if ((rc = ensure((void **)&l->r,       &l->r_cap,       n * (size_t)K * sizeof(int32_t))) != SH_OK) return rc;
    if ((rc = ensure((void **)&l->u,       &l->u_cap,       n * ulen_max * sizeof(int32_t))) != SH_OK) return rc;
    if ((rc = ensure((void **)&l->gplanes, &l->gplanes_cap, (size_t)3 * K)) != SH_OK) return rc;
    if ((rc = ensure((void **)&l->acc,     &l->acc_cap,     (size_t)12 * l->Nmax * sizeof(int32_t))) != SH_OK) return rc;
    const double t0 = now_ms();
    /* One pad per row, each from its own node's group: pool first, minted here if dry. */
    for (size_t i = 0; i < n; i++) {
        int slot = 0;
        took[i] = l->threads_running ? take_pads(l, gs[i], 1, &slot) : 0;
        if (took[i] == 1) {
            rp[i] = gs[i]->r_store + (size_t)slot * K;
            up[i] = gs[i]->u_store + (size_t)slot * gs[i]->u_len;
        } else {
            gen_scratch s = { l->gplanes, l->acc };
            int32_t *r1 = l->r + i * (size_t)K, *u1 = l->u + i * ulen_max;
            rc = generate(l, gs[i], 1, r1, u1, &s);
            if (rc != SH_OK) { snprintf(l->err, sizeof l->err, "pad bank exhausted; stall the request"); goto done; }
            rp[i] = r1; up[i] = u1;
            l->pads_missed++; gs[i]->pads_missed++;
        }
        l->pads_used++; gs[i]->pads_used++;
    }
    if (sh_integrity_failed(l)) { rc = SH_ERR_VERIFY; goto done; }
    for (size_t row = 0; row < n; row++) {
        sh_mask_range mr = { l->simd, x_field + row * (size_t)K, rp[row],
                             l->planes + row * (size_t)K,
                             l->planes + (n + row) * (size_t)K,
                             l->planes + (2 * n + row) * (size_t)K };
        sh_par_for(K, SH_PAR_MIN_MASK, sh_mask_range_fn, &mr);
    }
    {
        const size_t hn = sh_pack_field_gemm(l->hdr, (uint32_t)n, (uint32_t)n | 0x80000000u, nodes);
        sh_frame f = { SH_CMD_FIELD_GEMM, l->hdr, hn, l->planes, (size_t)3 * n * K };
        sh_reply rep;
        const double t1 = now_ms(); l->profile.mask_ms += t1 - t0;
        rc = sh_pipe_ring_live(l->pipe) ? sh_pipe_ring_exchange_work(l->pipe, &f, want, &rep, NULL, NULL) : SH_ERR_IO;
        if (rc == SH_ERR_IO) rc = sh_pipe_exchange_work(l->pipe, &f, 1, &rep, NULL, NULL);
        l->profile.wire_ms += now_ms() - t1;
        if (rc != SH_OK) {
            snprintf(l->err, sizeof l->err, "paired exchange: %s", sh_pipe_last_error(l->pipe));
            if (rc == SH_ERR_PROTO) rc = SH_ERR_VIOLATION;
            goto done;
        }
        l->exchanges++;
        if (rep.len != want) {
            snprintf(l->err, sizeof l->err, "worker returned %zu bytes, expected %zu", rep.len, want);
            rc = SH_ERR_VIOLATION; goto done;
        }
        if (!l->simd->reply32_balanced((const int32_t *)rep.data, want / 4)) {
            snprintf(l->err, sizeof l->err, "worker returned an int32 value outside the balanced field range");
            rc = SH_ERR_VIOLATION; goto done;
        }
        size_t off = 0;
        for (size_t i = 0; i < n; i++) {
            const sh_node *nd = &l->nodes[nodes[i]];
            const int32_t *ym = (const int32_t *)(rep.data + off);
            off += (size_t)nd->N * 4;
            bool ok = true;
            if (l->verify) {
                int64_t lhs[SH_FV_REPS], rhs[SH_FV_REPS];
                l->simd->unmask_fv(ym, up[i] + nd->u_off, nd->s32, SH_FV_REPS, nd->N, y_out[i], lhs);
                l->simd->fv_dots_x(x_field + i * (size_t)K, nd->st32, SH_FV_REPS, K, rhs);
                for (int q = 0; q < SH_FV_REPS; q++) ok = ok && lhs[q] == rhs[q];
            } else {
                l->simd->unmask(ym, up[i] + nd->u_off, (size_t)nd->N, y_out[i]);
            }
            l->macs += (uint64_t)nd->K * (uint64_t)nd->N;
            if (!ok) {
                l->verify_fail++;
                snprintf(l->err, sizeof l->err,
                         "%s: paired verification FAILED -- the worker lied or the field wrapped. "
                         "Link retired; recreate trusted state. Do not sample, stream, or cache this.", nd->name);
                rc = SH_ERR_VERIFY; goto done;
            }
        }
        l->profile.completed_calls++;
        rc = SH_OK;
    }
done:
    /* Taken pads are consumed whatever happened: releasing lets a refill overwrite them. */
    for (size_t i = 0; i < n; i++) release_pads(l, gs[i], took[i]);
    return rc;
}

4. Rebuild the library: make libggml-shielded.so GGML_SRC=/vm/nn2code/llama-src-new GGML_LIB=/vm/nn2code/llama-build-shared/bin > build-c1.log 2>&1; echo rc=$?
   If the compiler rejects something in the new function (a field or helper named differently in this file), look at how sh_link_gemm_stride_one right below does the same thing and adapt only that line. Do not change any existing function.

Do not run any model. Reply in two sentences only after the tool results show rc=0.
