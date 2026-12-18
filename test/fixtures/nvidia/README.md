# test/fixtures/nvidia

Real NVIDIA GPU confidential-computing evidence, for `test/cli-nvidia-gpu.test.mjs`:

- `hopperAttestationReport.txt`, `hopperCertChain.txt`, `1010_0200_882_96005E0001_PROD.swidtag`: from NVIDIA's nvtrust
  (`guest_tools/gpu_verifiers/local_gpu_verifier/src/verifier/samples/`), Apache License 2.0. An H100's SPDM
  GET_MEASUREMENTS report (driver 550.90.07, VBIOS 96.00.9F.00.01) and its attestation certificate chain, and a VBIOS RIM
  for another VBIOS.
- `NV_GPU_DRIVER_GH100_550.90.07.xml`, `NV_GPU_VBIOS_1010_0200_882_96009F0001.xml`: the reference integrity manifests
  for that report, as NVIDIA's RIM service (`https://rim.attestation.nvidia.com/v1/rim/<id>`) served them on 2026-12-18.

Their RIM signing certificates have expired by now, so the tests verify at a date inside their validity.
