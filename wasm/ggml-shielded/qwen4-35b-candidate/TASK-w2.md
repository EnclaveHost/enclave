# TASK w2: one "our engine" 35B entry that follows the page's Compute picker (auto / gpu / cpu)

File: /vm/nn2code/spill/eyesoff35/server.py   (do NOT restart the server, do NOT touch any other file)
Use a python heredoc that asserts each anchor occurs exactly once before replacing it.

0. First: cp server.py server.py.bak.compute_20261215

1. In LLAMA_SERVERS replace the two lines of the 8474 entry

     "label": "qwen4-35b-a3b (full GPU)", "sub": "our engine · V100 · MTP · 32k ctx"},

   with

     "label": "qwen4-35b-a3b (our engine)", "sub": "V100 or CPU · MTP · 32k ctx", "cpu_port": 8475},

   (the line above it with "port": 8474 and "path" stays as it is).

2. Replace
        VISIBLE_LLAMA_LABELS = {"run27_last", "qwen4-35b-a3b (full GPU)"}
   with
        VISIBLE_LLAMA_LABELS = {"run27_last", "qwen4-35b-a3b (our engine)"}

3. Directly AFTER the whole function _upstream_for_model (it ends with `    return UPSTREAM`, just before the
   comment `# System prompt adapted from on-chain config for 35B`), insert this block at top level:

# A model with a "cpu_port" runs on two llama-servers of the same engine and
# weights: "port" is the GPU instance, "cpu_port" the CPU one. The page's
# Compute choice (auto / gpu / cpu) picks between them.
LLAMA_CPU_PORT_BY_PATH = {s["path"]: s["cpu_port"] for s in LLAMA_SERVERS if s.get("cpu_port")}


def _port_healthy(port, timeout=2):
    try:
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
        conn.request("GET", "/health")
        resp = conn.getresponse()
        resp.read()
        conn.close()
        return resp.status == 200
    except Exception:
        return False


def _resolve_compute(model, target="auto"):
    """Return (host:port, "gpu" | "cpu" | None) for a model and Compute choice.

    cpu -> the CPU instance; gpu -> the GPU instance; auto -> the GPU instance
    when it answers /health, otherwise the CPU instance. Models without a CPU
    instance route as before and report None.
    """
    gpu = LLAMA_PORT_BY_PATH.get(model)
    cpu = LLAMA_CPU_PORT_BY_PATH.get(model)
    if not gpu or not cpu:
        return _upstream_for_model(model), None
    if target == "cpu":
        return "127.0.0.1:%d" % cpu, "cpu"
    if target == "gpu" or _port_healthy(gpu):
        return "127.0.0.1:%d" % gpu, "gpu"
    return "127.0.0.1:%d" % cpu, "cpu"

4. In _handle_chat replace the two lines

            if _upstream_for_model(model) != UPSTREAM:
                upstream = _upstream_for_model(model)

   with

            compute_used = None
            if _upstream_for_model(model) != UPSTREAM:
                upstream, compute_used = _resolve_compute(model, target)

5. In _handle_chat, directly after the line (occurs once)

                        event["tokens"] = token_count

   insert, at the same indentation:

                        if compute_used:
                            event["target"] = compute_used

6. In the /warmup handler, directly after the line (occurs once)

                port = LLAMA_PORT_BY_PATH.get(target)

   insert, at the same indentation:

                if port and LLAMA_CPU_PORT_BY_PATH.get(target):
                    port = int(_resolve_compute(target, (qs.get("target") or ["auto"])[0])[0].rsplit(":", 1)[1])

7. In _handle_title replace (occurs once)
                upstream=_upstream_for_model(model),
   with
                upstream=_resolve_compute(model)[0],

8. Change nothing else. Then show: diff server.py.bak.compute_20261215 server.py ; python3 -m py_compile server.py && echo COMPILE_OK
