import json, os, pathlib, sys, tempfile, unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'wasm'))
import wasm_manager as wm


class DraftModelEnv(unittest.TestCase):
    """nnDraftModel -> ENCLAVE_GGML_DFLASH2: only a plain file inside an attached volume."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        base = pathlib.Path(self.tmp.name)
        self.vol = base / 'vol'
        self.vol.mkdir()
        (self.vol / 'draft.gguf').write_bytes(b'GGUF')
        (self.vol / 'sub').mkdir()
        (self.vol / 'sub' / 'inner.gguf').write_bytes(b'GGUF')
        self.outside = base / 'outside.gguf'
        self.outside.write_bytes(b'GGUF')
        os.symlink(self.outside, self.vol / 'link.gguf')
        self.volumes = {'qwen4-35b': {'name': 'qwen4-35b', 'path': str(self.vol)}}

    def tearDown(self):
        self.tmp.cleanup()

    def env(self, cfg):
        return wm._nn_draft_model_env(json.dumps({'nnDraftModel': cfg}), self.volumes)

    def test_a_file_in_an_attached_volume_is_named_to_the_engine(self):
        e = self.env({'volume': 'qwen4-35b', 'file': 'draft.gguf'})
        self.assertEqual(e, {'ENCLAVE_GGML_DFLASH2': str((self.vol / 'draft.gguf').resolve())})

    def test_gpu_layers_ride_along_when_in_range(self):
        e = self.env({'volume': 'qwen4-35b', 'file': 'draft.gguf', 'gpuLayers': 99})
        self.assertEqual(e.get('ENCLAVE_GGML_DFLASH2_NGL'), '99')
        for bad in (True, -1, 1000, '99', 1.5):
            self.assertNotIn('ENCLAVE_GGML_DFLASH2_NGL', self.env({'volume': 'qwen4-35b', 'file': 'draft.gguf', 'gpuLayers': bad}))

    def test_nothing_outside_the_volume_is_ever_named(self):
        for name in ('../outside.gguf', '/etc/passwd', 'sub/inner.gguf', '..', 'draft.gguf/..', 'link.gguf', 'missing.gguf', 'draft.bin', ''):
            self.assertEqual(self.env({'volume': 'qwen4-35b', 'file': name}), {}, name)

    def test_an_unattached_volume_or_a_malformed_entry_is_no_draft(self):
        self.assertEqual(self.env({'volume': 'other', 'file': 'draft.gguf'}), {})
        for cfg in (None, 'draft.gguf', ['qwen4-35b', 'draft.gguf'], {'file': 'draft.gguf'}, {'volume': 'qwen4-35b'}, {'volume': 5, 'file': 'draft.gguf'}):
            self.assertEqual(self.env(cfg), {}, cfg)
        self.assertEqual(wm._nn_draft_model_env('', self.volumes), {})
        self.assertEqual(wm._nn_draft_model_env('not json', self.volumes), {})


if __name__ == '__main__':
    unittest.main()
