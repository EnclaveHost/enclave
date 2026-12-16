import os, pathlib, struct, sys, tempfile, unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'wasm'))
import wasm_manager as wm

TABLE = 'per_layer_token_embd.weight'


def gguf(path, tensors, total_data, kv_strings=3, align=32):
    """A GGUF v3 header with `tensors` [(name, data offset)] and a SPARSE data
    section of total_data bytes (no real weights: only the header is ever read)."""
    def s(b):
        return struct.pack('<Q', len(b)) + b
    kv = [s(b'general.architecture') + struct.pack('<I', 8) + s(b'qwen4exp'),
          s(b'general.alignment') + struct.pack('<II', 4, align),
          # an array of strings, like a tokenizer vocabulary: must be skipped, not choked on
          s(b'tokenizer.ggml.tokens') + struct.pack('<IIQ', 9, 8, kv_strings) + b''.join(s(b'tok%d' % i) for i in range(kv_strings)),
          s(b'some.floats') + struct.pack('<IIQ', 9, 6, 4) + struct.pack('<4f', 1, 2, 3, 4)]
    head = b'GGUF' + struct.pack('<IQQ', 3, len(tensors), len(kv)) + b''.join(kv)
    for name, off in tensors:
        head += s(name.encode()) + struct.pack('<I', 2) + struct.pack('<QQ', 8, 8) + struct.pack('<I', 0) + struct.pack('<Q', off)
    data0 = (len(head) + align - 1) // align * align
    with open(path, 'wb') as f:
        f.write(head)
        f.truncate(data0 + total_data)


class HostTensorRam(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.d = pathlib.Path(self.tmp.name)
        wm._GGUF_HOST_CACHE.clear()

    def tearDown(self):
        self.tmp.cleanup()

    def test_sizes_come_from_offsets_and_the_last_tensor_runs_to_the_end(self):
        p = self.d / 'm.gguf'
        gguf(p, [('b.weight', 4096), ('a.weight', 0), (TABLE, 8192)], 8192 + 1000)
        self.assertEqual(wm._gguf_tensor_spans(p), {'a.weight': 4096, 'b.weight': 4096, TABLE: 1000})

    def test_a_table_over_four_gib_is_host_memory_and_a_smaller_one_is_not(self):
        big, small = self.d / 'big.gguf', self.d / 'small.gguf'
        gguf(big, [('blk.0.w', 0), (TABLE, 4096)], 4096 + (5 << 30))
        gguf(small, [('blk.0.w', 0), (TABLE, 4096)], 4096 + (1 << 30))
        self.assertEqual(wm._gguf_host_bytes(big), 5 << 30)
        self.assertEqual(wm._gguf_host_bytes(small), 0)

    def test_other_tensors_however_large_are_not_host_memory(self):
        p = self.d / 'm.gguf'
        gguf(p, [('token_embd.weight', 0), ('output.weight', 6 << 30)], (6 << 30) + (6 << 30))
        self.assertEqual(wm._gguf_host_bytes(p), 0)

    def test_every_part_of_a_split_family_is_read(self):
        # the shape Qwen4-35B ships in: the table alone in the second part
        a, b = self.d / 'q-00001-of-00002.gguf', self.d / 'q-00002-of-00002.gguf'
        gguf(a, [('blk.0.w', 0), ('blk.1.w', 4096)], 8192)
        gguf(b, [(TABLE, 0)], 6 << 30)
        self.assertEqual(wm._gguf_host_bytes(a), 6 << 30)

    def test_a_file_that_is_not_a_gguf_counts_nothing_and_does_not_raise(self):
        junk, cut = self.d / 'junk.gguf', self.d / 'cut.gguf'
        junk.write_bytes(b'not a model at all')
        gguf(cut, [(TABLE, 0)], 6 << 30)
        with open(cut, 'r+b') as f:
            f.truncate(40)
        self.assertEqual(wm._gguf_host_bytes(junk), 0)
        self.assertEqual(wm._gguf_host_bytes(cut), 0)
        self.assertEqual(wm._gguf_host_bytes(self.d / 'missing.gguf'), 0)
        with self.assertRaises(ValueError):
            wm._gguf_tensor_spans(junk)

    def test_the_ledger_term_exists_for_gpu_tenants(self):
        # the plan must charge host-side bytes to a GPU tenant, and whole files to the rest
        src = (ROOT / 'wasm' / 'wasm_manager.py').read_text()
        self.assertIn('nn_report["residentBytes"] = host_resident if gpu_tenant else resident', src)
        self.assertIn('host_side[name] = _gguf_host_bytes(gguf)', src)


if __name__ == '__main__':
    unittest.main()
