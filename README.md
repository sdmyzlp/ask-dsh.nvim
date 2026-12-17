# ask-dsh.nvim

A small Neovim command that sends a question, a file path, and a line range
to an existing DeepSeek Harness (DSH) session. DSH receives it as a normal
user message and reads the code itself; the answer appears in DSH's normal
chat window.

This is deliberately one-way: Neovim sends the message, shows a "queued"
notification, and returns immediately. There is no chat UI in Neovim.

## Requirements

- Neovim 0.10 or newer (uses `vim.system`)
- `curl`
- DSH 0.3.0-rc.3 (the version this was written and tested against)
- The DSH web server (DSH Desktop or `dsh web`)

## Install

The project contains two parts:

- `dsh-plugin/` — a host-only DSH bundle. It registers two local HTTP routes
  and calls `ctx.sessionController.prompt`. Install that directory through
  DSH's **Plugins** page ("Add plugin", local directory), or with the
  `plugin_manager` tool (`install_bundle` with that directory).
- the Neovim plugin — install it with lazy.nvim:

```lua
{
  "sdmyzlp/ask-dsh.nvim",
  name = "ask-dsh.nvim",
  config = function()
    require("ask_dsh").setup({})
  end,
}
```

Then connect the current Neovim instance to a DSH session:

```vim
:ConnectDSH session-...
```

Get the session ID from the DSH session row's `...` menu -> **Copy Session ID**.
`:ConnectDSH` without an argument reports the current target. The command
sets the target for the current Neovim process and every later `:AskDSH`
uses it. It does not persist across restarts; run it again, or set
`session_id` in `setup()` to choose a target at startup. If no explicit
target is set, the plugin still falls back to `$DSH_SESSION_ID` (set for
shells started by DSH as tool calls, not usually in your own terminal).

The DSH bundle writes `~/.dsh-ask-nvim.json` on the machine running DSH.
When DSH runs on Windows and Neovim runs in WSL, the Neovim side tries
`/mnt/c/Users/$USER/.dsh-ask-nvim.json` and then any
`/mnt/c/Users/*/.dsh-ask-nvim.json`, followed by `~/.dsh-ask-nvim.json`.
Set `bridge_file` if your paths differ.

## Use

Select lines in Visual mode and type:

```vim
:'<,'>AskDSH why does this loop allocate twice?
```

`:AskDSH` also works in Normal mode (uses the current line). Running
`:AskDSH` without a question opens an input prompt. The line range is 1-based
and inclusive.

The message DSH receives contains only the question, path, and line range:

```text
Why does this loop allocate twice?

File: /home/user/project/train.py
Lines: 10-17
```

No source text is sent. The DSH agent reads the file at that path and line
range using its normal tools. This also means unsaved buffer changes are not
included; save the buffer first if DSH should see them. DSH's session applies
its usual model, tools, and permission preset; this plugin adds no special
tool access.

Switch to the DSH window to read the answer. Each subsequent `:AskDSH` in
that session continues the same conversation. If a turn is already running,
the new message waits in DSH's normal queue.

### Keymaps

The installed config maps these alongside the Telescope keys:

```lua
vim.keymap.set({ "n", "x" }, "<leader>ask", ":AskDSH ")
vim.keymap.set("n", "<leader>conn", ":ConnectDSH ")
```

Both open the command line with the command and a trailing space, so you
type the question or session ID and press Enter. From Visual mode,
`<leader>ask` preserves the selected line range automatically.

## Check and debug

- `:AskDSHStatus` reads the discovery file, calls the bridge's status route,
  and reports the bridge URL, DSH process ID, session ID, and file path.
- `:AskDSH` reports bridge errors in a Neovim error notification. When curl
  fails it still tries to show the JSON `error.message` returned by DSH.
- The discovery file contains the per-activation token. Do not print or
  share it. It is removed when the DSH plugin unloads.

When changing `dsh-plugin/` during development, reinstall the bundle. If DSH
reports `restart-required` (as this Desktop installation did after a linked
file change), restart DSH to load the new host code.

To inspect the bridge without Neovim, use the discovery file:

```sh
DISCOVERY_FILE="/path/to/.dsh-ask-nvim.json" python3 - <<'PY'
import json, os, urllib.request
d = json.load(open(os.environ["DISCOVERY_FILE"]))
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
req = urllib.request.Request(d["statusUrl"],
    headers={"Authorization": "Bearer " + d["token"]})
print(opener.open(req, timeout=5).read().decode())
PY
```

WSL commonly has an HTTP proxy exported. Both the plugin and this example
bypass it for loopback: curl uses `--noproxy '*'`, and urllib uses an empty
`ProxyHandler`. Without that, `127.0.0.1` can return `502 Bad Gateway`.

### Wire contract

`POST /__ask-dsh/v1/prompt` with `Authorization: Bearer <token>`:

```json
{
  "v": 1,
  "sessionId": "session-...",
  "requestId": "32 hex characters",
  "text": "the complete user message"
}
```

Success is `202 {"ok":true,"requestId":"..."}`. That means the message was
accepted into the session inbox, not that DSH answered. Errors are JSON:
`{"ok":false,"error":{"code":"...","message":"..."}}`.

The bridge maps a missing session to 404, a busy prompt rejection to 409,
validation failures to 400, an oversized body (over 1 MiB) to 413, and a
prompt timeout (30 seconds) to 504. `requestId` is forwarded to DSH as the
idempotency key for prompt admission.

## Deliberately not included (v0.1)

- No answer streaming or output buffer in Neovim
- No source excerpt in the prompt; DSH reads the file at the given path and lines
- No active-session detection or session picker; the target session is explicit
- No persistent `:ConnectDSH` binding; it applies to the current Neovim process
- No per-project session mapping (set `session_id` per project config if needed)
- No column-level range precision; Visual selections use their whole lines
- No DSH Client-side UI plugin
- No TLS/custom-certificate handling; this targets DSH's default loopback HTTP

The implementation intentionally keeps state in two places only: the
discovery file and the DSH session itself. There is no database or cache.

## Tests

From this directory:

```sh
node --test tests/dsh_bridge_test.mjs
nvim --headless -u NONE -l tests/nvim_unit.lua
python3 tests/test_neovim.py
```

The first suite mounts the host bundle against a fake Cordis context and a
real local HTTP server. The second checks prompt building, discovery-file
reading, and the session-selection command. The third drives the real Neovim
commands and real `curl` against a mock bridge. The live installation was also checked against DSH Desktop
0.3.0-rc.3: `/__ask-dsh/v1/prompt` produced a normal user message in a new
DSH session and DSH answered it in its chat log.
