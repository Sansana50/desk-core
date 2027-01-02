# Security Policy / 安全策略

## Supported Versions

| Version | Supported |
| :--- | :---: |
| `v2.2.x` | ✅ Active |
| `v2.1.x` | ⚠️ Security fixes only |
| `< v2.1.0` | ❌ Unsupported |

## Security Model & Boundaries

- **Network Perimeter**: Desk Core is designed for private LANs, loopback, and Tailscale (`100.64.0.0/10`) only. Never expose port `8890` directly to the public internet without a TLS reverse proxy.
- **Auth & Least Privilege**:
  - Admin token (`data/auth-token`, `0600`) protects all `/api/*` endpoints via a centralized default-deny Fail-Closed gate. Query-string `?token=` authentication is disabled by default; all browser & SSE traffic uses HTTP headers (`X-DeskCore-Token`).
  - Scoped sensor token (`data/sensor-token`, `X-DeskSensor-Token`) is strictly limited to `POST /api/sensor/report`. Keep ESP32 / ESPHome nodes on a trusted/isolated local Wi-Fi network.
- **Supply Chain Integrity**:
  - All GitHub Actions are pinned to immutable 40-char commit SHAs.
  - All 7 third-party Android Sherpa-ONNX build inputs are SHA-256 verified against `android-voice/third-party-digests.sha256` before compilation/packaging.
  - Release APKs are verified against the persistent release certificate SHA-256 fingerprint (`7ddf76b8774c1c689384480fe419363c7f6aa2a92c89db1c188b6a7411193a33`) and published alongside `SHA256SUMS.txt`.
- **Voiceprint Threat Model**: CAM++ speaker recognition filters background media and household speakers for convenience; it is not cryptographically resistant to replay or voice-cloning attacks.

## Reporting a Vulnerability

Please report suspected security issues via GitHub Private Vulnerability Reporting (Security Advisories) on `Sansana50/desk-core`, or open a minimal issue requesting private contact without posting exploit payloads or private credentials publicly.
