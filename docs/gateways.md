# Gateways

[Documentation](../README.md#documentation) · [中文](zh/gateways.md)

Connect multiple Gate instances across isolated networks, offices, cloud VPCs, or home labs into one browser panel — without exposing SSH ports across networks or chaining jump hosts.

- **One-step peer connection:** click **Gateways** in the sidebar footer → **Add Gate**, then enter a name, the peer Gate's HTTP(S) URL, and its access token. Rotate tokens or disconnect peers anytime.
- **Full remote routing:** remote servers appear directly in the sidebar with a source label. Conversations, live streaming events, interactive questions, SFTP file previews, Ghostty SSH terminals, and scheduled prompts all proxy seamlessly through the owning Gate.
- **Direct peering, zero loops:** each peer publishes only its own local servers, so bidirectional links never create duplicate entries or relay loops (**Add server** always saves SSH accounts on the Gate you signed in to).
- **Isolated & secure:** server-to-server requests authenticate with stored Bearer tokens — browser cookies are never forwarded and peer tokens are never exposed to the browser. Offline peers keep their last observed sessions visible as `Unknown` without affecting other Gates.
