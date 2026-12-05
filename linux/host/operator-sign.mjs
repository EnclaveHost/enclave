// linux/host/operator-sign.mjs KEYFILE - signs one message with the host operator's key (personal_sign) and prints the
// signature. The message comes on standard input, the key is read from the file and never leaves this process. The
// host image carries this as one bundled file (image/bundle.mjs); the tunnel agent calls it for the attach message
// that binds the operator's consent to this boot's transport key and this TPM (relay/host-delegation.mjs).
import fs from "node:fs";
import { privateKeyToAccount } from "viem/accounts";
const key = fs.readFileSync(process.argv[2], "utf8").trim();
if (!/^0x[0-9a-fA-F]{64}$/.test(key)) { console.error("the operator key file does not hold 0x and 64 hex digits"); process.exit(2); }
const message = fs.readFileSync(0, "utf8");
if (!message || message.length > 1024 || /[^\x20-\x7e]/.test(message)) { console.error("the message is 1 to 1024 printable characters"); process.exit(2); }
const account = privateKeyToAccount(key);
process.stdout.write(JSON.stringify({ address: account.address.toLowerCase(), signature: await account.signMessage({ message }) }) + "\n");
