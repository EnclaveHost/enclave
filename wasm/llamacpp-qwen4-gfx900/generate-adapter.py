#!/usr/bin/env python3
# generate-adapter.py LISTEN_PORT ENGINE_PORT: what eyesoff-ai asks of an upstream engine, answered by llama-server on this machine:
#   POST /api/generate {prompt, raw: true, stream, options} -> one JSON object a line, as Ollama and ruby-gfx900 send them
#   GET  /v1/models, /health -> passed on
# Listens on 127.0.0.1 only. A reader that goes away ends the reply in the engine as well.
import http.client
import json
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

LISTEN, ENGINE = int(sys.argv[1]), int(sys.argv[2])
# the engine serves one reply at a time: who does not get it within WAIT seconds is told so (503) and can go elsewhere
WAIT = 2.0
TURN = threading.Semaphore(1)
OPTIONS = {"num_predict": "n_predict", "temperature": "temperature", "top_p": "top_p", "top_k": "top_k", "min_p": "min_p",
           "stop": "stop", "seed": "seed", "repeat_penalty": "repeat_penalty", "repeat_last_n": "repeat_last_n"}

# markers of the chat format that the server leaves out of a reply unless they are asked for; the app reads them
MARKERS = ["<think>", "</think>", "<tool_call>", "</tool_call>"]


def completion(body):
    if not body.get("raw"):
        raise ValueError("only raw prompts are supported")
    req = {"prompt": body["prompt"], "stream": True, "cache_prompt": True, "min_p": 0.0, "repeat_penalty": 1.0,
           "preserved_tokens": MARKERS}
    for k, v in (body.get("options") or {}).items():
        if k in OPTIONS and v is not None:
            req[OPTIONS[k]] = v
    return req


def events(resp):
    """the JSON objects of an event stream"""
    for line in resp:
        line = line.strip()
        if line.startswith(b"data:"):
            data = line[5:].strip()
            if data and data != b"[DONE]":
                yield json.loads(data)
        elif line.startswith(b"error:"):
            yield {"error": json.loads(line[6:])}


def reply_lines(model, evs):
    """engine events -> (text piece or None, final line or None)"""
    for e in evs:
        if "error" in e:
            err = e["error"]
            yield {"model": model, "error": err.get("message", str(err)) if isinstance(err, dict) else str(err)}
            return
        if e.get("content"):
            yield {"model": model, "response": e["content"], "done": False}
        if e.get("stop"):
            yield {"model": model, "response": "", "done": True, "done_reason": "length" if e.get("stop_type") == "limit" else "stop",
                   "eval_count": e.get("tokens_predicted", 0), "prompt_eval_count": e.get("tokens_evaluated", 0)}
            return


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_):
        pass

    def send(self, status, data, ctype="application/json"):
        self.send_response(status)
        self.send_header("content-type", ctype)
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path not in ("/v1/models", "/health"):
            return self.send(404, b'{"error":"not found"}')
        c = http.client.HTTPConnection("127.0.0.1", ENGINE, timeout=20)
        try:
            c.request("GET", self.path)
            r = c.getresponse()
            self.send(r.status, r.read())
        except OSError as e:
            self.send(503, json.dumps({"error": f"the engine does not answer: {e}"}).encode())
        finally:
            c.close()

    def do_POST(self):
        try:
            body = json.loads(self.rfile.read(int(self.headers.get("content-length", 0))))
            if self.path != "/api/generate":
                return self.send(404, b'{"error":"not found"}')
            req = json.dumps(completion(body)).encode()
        except (ValueError, KeyError) as e:
            return self.send(400, json.dumps({"error": str(e)}).encode())
        if not TURN.acquire(timeout=WAIT):
            return self.send(503, b'{"error":"the engine is busy with another reply"}')
        try:
            self.generate(body, req)
        finally:
            TURN.release()

    def generate(self, body, req):
        model = body.get("model", "")
        c = http.client.HTTPConnection("127.0.0.1", ENGINE, timeout=600)
        try:
            c.request("POST", "/completion", req, {"content-type": "application/json"})
            r = c.getresponse()
            if r.status != 200:
                d = r.read()
                try:
                    msg = json.loads(d)["error"]["message"]
                except (ValueError, KeyError, TypeError):
                    msg = f"the engine answered {r.status}"
                return self.send(r.status, json.dumps({"error": msg}).encode())
            if body.get("stream") is False:
                text, last = "", {"model": model, "done": True}
                for o in reply_lines(model, events(r)):
                    text += o.get("response", "")
                    last = o
                last["response"] = text
                return self.send(200, json.dumps(last).encode())
            self.send_response(200)
            self.send_header("content-type", "application/x-ndjson")
            self.send_header("transfer-encoding", "chunked")
            self.end_headers()
            for o in reply_lines(model, events(r)):
                d = json.dumps(o, ensure_ascii=False).encode() + b"\n"
                self.wfile.write(b"%x\r\n%s\r\n" % (len(d), d))
                self.wfile.flush()
            self.wfile.write(b"0\r\n\r\n")
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True
        except OSError as e:
            try:
                self.send(503, json.dumps({"error": f"the engine does not answer: {e}"}).encode())
            except OSError:
                self.close_connection = True
        finally:
            c.close()  # the engine stops generating when its reader is gone


if __name__ == "__main__":
    ThreadingHTTPServer.daemon_threads = True
    ThreadingHTTPServer(("127.0.0.1", LISTEN), Handler).serve_forever()
