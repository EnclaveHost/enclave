// linux/host/image/bundle.mjs OUT_DIR - the parts of the host image that need libraries, each as one file
// (esbuild, from this tree's own node_modules, as network/build.mjs does): the lease service and the operator's signer.
import { build } from "esbuild";
import path from "node:path";
import { fileURLToPath } from "node:url";
const here = path.dirname(fileURLToPath(import.meta.url)), out = path.resolve(process.argv[2]);
// and the Enclave network agent with the two files it looks for beside itself, as network/build.mjs makes them
const N = "../../../network/";
for (const [entry, file] of [["../leased.mjs", "leased.bundle.mjs"], ["../operator-sign.mjs", "operator-sign.mjs"],
    [N + "entries/privacy-agent.mjs", "privacy-agent.mjs"], [N + "windows-circuit-worker.mjs", "windows-circuit-worker.mjs"], [N + "ingress-thread.mjs", "ingress-thread.mjs"]])
  await build({ entryPoints: [path.join(here, entry)], outfile: path.join(out, file), bundle: true, platform: "node", format: "esm", target: "node18", legalComments: "none",
    banner: { js: 'import {createRequire as bundleRequire} from "node:module"; const require=bundleRequire(import.meta.url);' } });
