# test/fixtures/nvidia

Real NVIDIA GPU confidential-computing evidence, for `test/cli-nvidia-gpu.test.mjs`:

- `hopperAttestationReport.txt`, `hopperCertChain.txt`, `1010_0200_882_96005E0001_PROD.swidtag`: from NVIDIA's nvtrust
  (`guest_tools/gpu_verifiers/local_gpu_verifier/src/verifier/samples/`), Apache License 2.0. An H100's SPDM
  GET_MEASUREMENTS report (driver 550.90.07, VBIOS 96.00.9F.00.01) and its attestation certificate chain, and a VBIOS RIM
  for another VBIOS.
- `NV_GPU_DRIVER_GH100_550.90.07.xml`, `NV_GPU_VBIOS_1010_0200_882_96009F0001.xml`: the reference integrity manifests
  for that report, as NVIDIA's RIM service (`https://rim.attestation.nvidia.com/v1/rim/<id>`) served them on 2026-12-18.

Their RIM signing certificates have expired by now, so the tests verify at a date inside their validity.

NVSwitch and the fabric:

- `hgx_gpu_evidence.json`, `hgx_switch_evidence.json`: from nvtrust's PPCIe verifier (`guest_tools/ppcie-verifier-sdk-cpp/tests/data/`),
  Apache License 2.0. One HGX system's evidence over one nonce: 8 H100s (driver 590.12, for which NVIDIA's RIM service
  publishes no driver RIM) and 4 LS10 NVSwitches (BIOS 96.10.73.00.01).
- `NV_SWITCH_BIOS_5612_0002_890_9610730001.xml`: that switch BIOS's RIM, as NVIDIA's RIM service served it on 2026-12-18.
- `switchAttestationReportInvalidSignature.txt`: from NVIDIA's attestation-sdk (`nv-attestation-sdk-cpp/unit-tests/testdata/`),
  Apache License 2.0: a switch report whose signature does not verify.

- `ocsp-recorded.json`: NVIDIA's OCSP responder (`https://ocsp.ndis.nvidia.com/`) answering for every certificate of the
  H100 sample's attestation chain and both of its RIM signing chains, recorded on 2026-12-18 over one fixed nonce
  (request DER, hex, to response DER, base64). `test/cli-nvidia-ocsp.test.mjs` replays them at the recorded time.
