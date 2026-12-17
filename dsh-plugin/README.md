# dsh-ask-nvim

The DSH host half of [ask-dsh.nvim](../README.md).

It registers two loopback-only routes in the running DSH web server:

- `POST /__ask-dsh/v1/prompt` submits `{ v, sessionId, requestId, text }` as a
  normal queued user prompt through `ctx.sessionController.prompt`.
- `GET /__ask-dsh/v1/status` is a small token-protected health check.

At startup it writes `~/.dsh-ask-nvim.json` (or the path in `bridgeFile`
config) with the DSH origin, endpoint URLs, and a per-process random token.
The file is removed when this plugin unloads. The token protects the route;
the route is only reachable locally through DSH's normal request checks.

Install this directory as a DSH bundle, then choose a DSH session in
`ask-dsh.nvim` with `:ConnectDSH <SessionID>`. No DSH UI is added: the
message and response appear in that session's normal chat view.
