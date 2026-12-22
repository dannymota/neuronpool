// Secure Enclave helper reference CLI (not compiled in CI).
// Production would call SecKeyCreateRandomKey with kSecAttrTokenIDSecureEnclave
// (P-256) and emit a Managed Device Attestation / App Attest blob.
// Tests point NEURONPOOL_SE_ATTEST at the sibling se-attest.mjs fixture; nothing picks it up by default.
//
// Usage:
//   se-attest create-key
//   se-attest attest <nonce>

import Foundation
import Security

@main
struct SeAttest {
    static func main() {
        let args = Array(CommandLine.arguments.dropFirst())
        guard let cmd = args.first else {
            fputs("usage: se-attest create-key | attest <nonce>\n", stderr)
            exit(2)
        }
        switch cmd {
        case "create-key":
            // Real impl: SecKeyCreateRandomKey + kSecAttrTokenIDSecureEnclave.
            fputs("se-attest: compile on macOS; CI uses se-attest.mjs\n", stderr)
            exit(1)
        case "attest":
            fputs("se-attest: compile on macOS; CI uses se-attest.mjs\n", stderr)
            exit(1)
        default:
            fputs("unknown command: \(cmd)\n", stderr)
            exit(2)
        }
    }
}
