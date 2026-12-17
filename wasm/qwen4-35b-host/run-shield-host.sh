#!/bin/bash
# run-shield.sh <label> <draft: mtp|none> [extra VAR=val ...]: eyesoff-ai under the candidate wasmtime with the
# shielded backend (masked offload to a scratch worker on 127.0.0.1:9713), Qwen4-35B Q4_K_M, port 8481.
# Mirrors wasm_manager.py _shielded_tenant_env: no local card, zero offloaded layers, backend through GGML_BACKEND_PATH.
R=/vm/nn2code/wt-pin; L=$R/ell/enclave-llamacpp-linux-x64-gpu/lib; V=$R/vol/qwen4-35b-a3b-gguf; S=/vm/nn2code/spill/eyesoff35/shielded35
label=$1; draft=$2; shift 2
D=""; [ "$draft" = mtp ] && D='"draft":"mtp","draft_tokens":3,'
CFG='{"model_volume":"qwen4-35b-a3b-gguf","backend":"ggml","name":"qwen4-35b-a3b","template":"chatml","n_layers":40,"kv_layers":10,"n_kv_heads":2,"head_dim":256,"vocab":248320,"eos":[248046,248044],"tokenizer":"host","host_bytes":11520258048,'"$D"'"system_prompt":"You are a helpful assistant."}'
systemctl --user stop wt35-test 2>/dev/null; sleep 2
E=""; for kv in "$@"; do E="$E -E $kv"; done
systemd-run --user --unit=wt35-test --collect -p MemoryHigh=90G -p MemoryMax=100G \
  -E LD_LIBRARY_PATH=$L -E CUDA_VISIBLE_DEVICES= -E ENCLAVE_GGML_N_GPU_LAYERS=0 \
  -E GGML_BACKEND_PATH=$R/shield/libggml-shielded.so -E ENCLAVE_GGML_EXTRA_BUFTS=0 \
  -E SHIELDED_HOST=127.0.0.1 -E SHIELDED_PORT=9713 -E SHIELDED_CALIB=${CALIB:-$S/qwen4-35b-a3b.calib} \
  -E SHIELDED_RESERVE_BYTES=${RESERVE:-8000000000} -E SHIELDED_PROFILE=1 -E SHIELDED_VERBOSE=1 \
  -E ENCLAVE_GGML_BACKEND_DIR=$R/backends-cpu -E ENCLAVE_GGML_N_RS_SEQ=3 -E ENCLAVE_GGML_LAZY_MODE=off -E ENCLAVE_GGML_N_CTX=8192 \
  -E ENCLAVE_GGML_MAX_SESSIONS=4 -E ENCLAVE_GGML_N_THREADS=8 \
  -E ENCLAVE_GGML_DFLASH2=$S/dflash2/out/Qwen4-35B-A3B-DFlash2-q8_0-headq4.gguf -E ENCLAVE_GGML_DFLASH2_NGL=0 $E \
  -p StandardOutput=file:/tmp/claude-1000/wt35-$label.log -p StandardError=file:/tmp/claude-1000/wt35-$label.log \
  $R/target/release/wasmtime serve -Scli -Shttp -Snn --addr 127.0.0.1:8481 -S nn-graph=ggml::$V --dir /vm/enclave-volumes/.src/qwen4-35b-a3b-gguf::/models/qwen4-35b-a3b-gguf \
  --env ENCLAVE_MODELS=qwen4-35b-a3b-gguf --env ENCLAVE_NN_PRELOADS=qwen4-35b-a3b-gguf --env ENCLAVE_GGML_N_CTX=8192 --env ENCLAVE_GGML_MAX_SESSIONS=4 --env ENCLAVE_GGML_POOLED=1 --env ENCLAVE_VRAM_BYTES=${VRAM:-33285996544} --env "ENCLAVE_CONFIG=$CFG" \
  $R/guest-target/wasm32-wasip2/release/eyesoff_ai.wasm >/dev/null 2>&1
for i in $(seq 120); do curl -s -m 3 127.0.0.1:8481/ping >/dev/null 2>&1 && { echo "$label: listening"; exit 0; }; systemctl --user is-active -q wt35-test || { echo "$label: died"; tail -5 /tmp/claude-1000/wt35-$label.log | cut -c1-300; exit 1; }; sleep 3; done; echo "$label: timeout"
