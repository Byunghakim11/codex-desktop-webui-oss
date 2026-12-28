# Optional My Mirror Computer integration

The WebUI can embed a separately configured My Mirror Computer viewer under
`/_remote/`. Integration is off unless the operator supplies its own
Cloudflare Access configuration, an authenticated compatible ticket issuer,
signaling service, device registration and reviewed viewer assets.

The patches are based on [My Mirror Computer](https://github.com/mrjinkyu8705/my-mirror-computer)
at commit `63dde81eb7c96ca8524850fba95dcbd23b9abb7a`. The original
[Apache-2.0 license](UPSTREAM_LICENSE) and [notice](UPSTREAM_NOTICE) apply to
the upstream-derived changes. No hosted deployments or prebuilt bundles are included.

On a fresh checkout of that revision, run `git -c core.autocrlf=false apply` for each patch in this order:

1. `overlay.patch`
2. `save-as-20261118.patch`
3. `renewal-20261125.patch`
4. `continuity-20261127.patch`
5. `deferred-renewal-20261203.patch`

Install locked dependencies with `npm ci` and run `npm run typecheck --workspace @mirror/viewer`.
Build that workspace with `--base=/_remote/` and an operator-provided
`VITE_SIGNALING_WS_URL` matching the registered service.

Before building or testing the patched Python host package, copy
`UPSTREAM_LICENSE` and `UPSTREAM_NOTICE` into
`apps/host-agent/src/mirror_host_agent/` as `LICENSE` and `NOTICE`.

Keep runtime configuration and credentials outside the repository.
The WebUI reads `remote-bridge.json` from `CODEX_WEBUI_DATA_DIR`.
It requires an enabled configuration with the operator's `publicOrigin`,
an immutable Pages deployment as `backendOrigin`, the registered `deviceId`,
the absolute viewer `assetRoot`, and an `assetManifest` mapping every
served HTML, JS and CSS path to its SHA-256. The ticket issuer must support
the shared WebUI ticket endpoint with the expected audience and origin.

On supported browsers, **Receive** opens a save-location picker before
requesting the file. Cancelling the picker stops that attempt. The viewer
saves received bytes after verifying size and SHA-256. If the picker is
unavailable, the viewer hands off to the browser's download manager.
