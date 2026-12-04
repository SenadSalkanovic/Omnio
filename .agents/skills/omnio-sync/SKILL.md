---
name: omnio-sync
description: Propagate a confirmed Omnio change across the browser, desktop client, Android client, terminal server, desktop server and Android server. Use for feature parity, client and host compatibility, or rebuilding and verifying the app variants together.
---

# Sync Omnio variants

1. Read the repository instructions, the confirmed change, and
   [the compatibility guide](../../../docs/COMPATIBILITY.md). Identify which
   variants inherit the change through a shared source and which need native
   updates. If the confirmed implementation already exists, preserve its behavior
   and use it to identify the inputs, results and failure states to carry across.
2. Update the shared API, assets or admin panel once. Update the Kotlin client
   and Rust desktop sync only where they implement the changed behavior.
   Keep existing clients and stored data working when the API or schema changes.
   Carry strings and defaults through the affected clients and hosts.
3. Build from the same working tree. Rebuild `web/dist` before embedding it.
   Restage desktop and Android server payloads from current source, and test
   the packaged hosts along with the terminal entry point. Apply app-specific
   build and versioning instructions from the compatibility and release guides.
4. Run the shared host smoke and exercise the real clients against every host.
   Check the changed behavior in all applicable cells and verify that data
   written by one client appears in the others on the same library. Use
   disposable libraries, credentials and app profiles.
5. Record the tested artifacts, platform and results per pairing. Identify
   any failed or unrun cells and the concrete reason. Follow through on
   failures in the implementation, staging or documented connection path.
