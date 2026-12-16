# TASK w1: add the full-GPU 35B server to the eyesoff model picker

File: /vm/nn2code/spill/eyesoff35/server.py   (do NOT restart the server, do NOT touch anything else)

1. First: cp server.py server.py.bak.gpu35_20261215
2. In the LLAMA_SERVERS list (near line 43), add this entry as the LAST element of the list,
   after the run27_last entry and before the closing `]`:

    {"port": 8474, "path": "/vm/enclave-volumes/.src/qwen4-35b-a3b-gguf/Qwen4-35B-A3B-UD-Q4_K_M-00001-of-00002.gguf",
     "label": "qwen4-35b-a3b (full GPU)", "sub": "our engine · V100 · MTP · 32k ctx"},

3. In _handle_models (near line 1447) change the line

        VISIBLE_LLAMA_LABELS = {"run27_last"}

   to

        VISIBLE_LLAMA_LABELS = {"run27_last", "qwen4-35b-a3b (full GPU)"}

4. Change nothing else. Then run and show the output of:
   diff server.py.bak.gpu35_20261215 server.py ; python3 -m py_compile server.py && echo COMPILE_OK
