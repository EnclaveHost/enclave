# cli/roots: the certificate roots the enclave CLI carries

`amd/<product>-cert_chain.pem`: AMD's ASK and ARK for each SEV-SNP product line, as AMD's key distribution service
serves them (`https://kdsintf.amd.com/vcek/v1/<product>/cert_chain`). The CLI loads them through `cli/roots.mjs`, which
refuses a chain whose ARK is not the one pinned by sha256 in `relay/snp-verify.mjs` (AMD_ARK_SHA256), so a changed file
fails loudly instead of moving the root. `enclave local connect` hands them, with the chip's own VCEK and AMD's CRL, to a
local app's attestation dialog, which verifies the chain and the report's signature in the browser.

`intel/Intel_SGX_Provisioning_Certification_RootCA.pem`: Intel's SGX root CA, where the PCK chain of every TDX and SGX
DCAP quote ends. Downloaded 2026-12-18 from Intel
(`https://certificates.trustedservices.intel.com/Intel_SGX_Provisioning_Certification_RootCA.cer`, converted to PEM) and
byte-identical to the copy google/go-tdx-guest embeds. `cli/roots.mjs` (`intelRoot`) refuses it unless it is self-signed
and its SHA-256 is `44a0196b2b99f889b8e149e95b807a350e7424964399e885a7cbb8ccfab674d3`. Nothing verifies a TDX quote with it
yet: the browser and Node verifiers judge AMD SEV-SNP only, and this machine has no TDX guest.

`nvidia/NVIDIA_Device_Identity_CA.pem` and `nvidia/NVIDIA_CoRIM_signing_Root_CA.pem`: NVIDIA's roots for GPU
confidential computing, as nvtrust ships them (`guest_tools/gpu_verifiers/local_gpu_verifier/src/verifier/certs/`,
`verifier_device_root.pem` and `verifier_RIM_root.pem`), fetched 2026-12-18 and matching the SHA-256 values
`docs/security/independent-verifier-references.md` recorded independently. The device root ends every GPU attestation
chain, the CoRIM root every reference integrity manifest's signing chain. `cli/nvidia-gpu.mjs` verifies a CC-mode card
against them (`enclave local connect` serves the verdict at `/.well-known/enclave-connect/gpu`).
