# cli/roots: the certificate roots the enclave CLI carries

`amd/<product>-cert_chain.pem`: AMD's ASK and ARK for each SEV-SNP product line, as AMD's key distribution service
serves them (`https://kdsintf.amd.com/vcek/v1/<product>/cert_chain`). The CLI loads them through `cli/roots.mjs`, which
refuses a chain whose ARK is not the one pinned by sha256 in `relay/snp-verify.mjs` (AMD_ARK_SHA256), so a changed file
fails loudly instead of moving the root. `enclave local connect` hands them, with the chip's own VCEK and AMD's CRL, to a
local app's attestation dialog, which verifies the chain and the report's signature in the browser.
