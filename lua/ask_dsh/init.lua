local M = {}

local defaults = {
  session_id = nil,
  bridge_file = nil,
  curl = 'curl',
  timeout_ms = 30000,
}

M.config = vim.deepcopy(defaults)

local function notify(message, level)
  vim.notify('ask-dsh: ' .. message, level or vim.log.levels.INFO)
end

function M.setup(opts)
  M.config = vim.tbl_deep_extend('force', vim.deepcopy(defaults), opts or {})
  M._install_command()
  return M.config
end

function M._install_command()
  vim.api.nvim_create_user_command('AskDSH', function(args)
    M.ask(args)
  end, {
    nargs = '*',
    range = true,
    desc = 'Ask DSH about the selected lines',
  })
  vim.api.nvim_create_user_command('AskDSHStatus', function()
    M.status()
  end, {
    desc = 'Check the DSH bridge configured for ask-dsh.nvim',
  })
  vim.api.nvim_create_user_command('ConnectDSH', function(args)
    M.connect(args.args)
  end, {
    nargs = '?',
    desc = 'Set the DSH session used by :AskDSH',
  })
end

local function bridge_candidates()
  if M.config.bridge_file and M.config.bridge_file ~= '' then
    return { vim.fn.expand(M.config.bridge_file) }
  end
  if vim.env.ASK_DSH_BRIDGE_FILE and vim.env.ASK_DSH_BRIDGE_FILE ~= '' then
    return { vim.env.ASK_DSH_BRIDGE_FILE }
  end

  local candidates = {}
  local seen = {}
  local function add(path)
    if path and path ~= '' and not seen[path] then
      seen[path] = true
      candidates[#candidates + 1] = path
    end
  end

  if vim.env.WSL_DISTRO_NAME then
    local user = vim.env.USER or vim.env.LOGNAME
    if user and user ~= '' then
      add('/mnt/c/Users/' .. user .. '/.dsh-ask-nvim.json')
    end
    for _, path in ipairs(vim.fn.glob('/mnt/c/Users/*/.dsh-ask-nvim.json', false, true)) do
      add(path)
    end
  end
  add(vim.fn.expand('~/.dsh-ask-nvim.json'))
  return candidates
end

function M._read_bridge()
  local candidates = bridge_candidates()
  local path
  for _, candidate in ipairs(candidates) do
    if vim.uv.fs_stat(candidate) then
      path = candidate
      break
    end
  end
  if not path then
    error('bridge file not found. Tried:\n  ' .. table.concat(candidates, '\n  ')
      .. '\nStart DSH with the Ask DSH from Neovim bundle enabled, or set bridge_file in setup().', 0)
  end

  local fd, open_err = io.open(path, 'rb')
  if not fd then
    error(('cannot read bridge file %s: %s'):format(path, tostring(open_err)), 0)
  end
  local contents = fd:read('*a')
  fd:close()

  local ok, bridge = pcall(vim.json.decode, contents)
  if not ok or type(bridge) ~= 'table' then
    error(('bridge file %s is not valid JSON'):format(path), 0)
  end
  if bridge.version ~= 1 then
    error(('bridge file %s has unsupported version %s'):format(path, tostring(bridge.version)), 0)
  end
  if type(bridge.url) ~= 'string' or type(bridge.token) ~= 'string' then
    error(('bridge file %s is missing url or token'):format(path), 0)
  end
  return bridge, path
end

--- Build the ordinary user prompt sent to DSH. Kept pure for debugging and tests.
function M._build_prompt(context)
  local range = tostring(context.line_start)
  if context.line_end ~= context.line_start then
    range = range .. '-' .. tostring(context.line_end)
  end

  return table.concat({
    vim.trim(context.question),
    '',
    'File: ' .. context.path,
    'Lines: ' .. range,
  }, '\n')
end

local function capture_context(args)
  local path = vim.api.nvim_buf_get_name(0)
  if path == '' then
    error('the current buffer has no file name', 0)
  end
  path = vim.fn.fnamemodify(path, ':p')

  local line_start
  local line_end
  if args.range and args.range > 0 and args.line1 and args.line1 > 0 then
    line_start, line_end = args.line1, args.line2
  else
    line_start = vim.api.nvim_win_get_cursor(0)[1]
    line_end = line_start
  end

  return {
    question = vim.trim(args.args or ''),
    path = path,
    line_start = line_start,
    line_end = line_end,
  }
end

local function request_id()
  local entropy = table.concat({
    tostring(vim.uv.hrtime()),
    tostring(vim.uv.os_getpid()),
    tostring(math.random()),
  }, ':')
  return vim.fn.sha256(entropy):sub(1, 32)
end

local function error_from_response(obj)
  local output = vim.trim(obj.stdout or '')
  local ok, decoded = pcall(vim.json.decode, output)
  if ok and type(decoded) == 'table' and type(decoded.error) == 'table' then
    return tostring(decoded.error.message or decoded.error.code or 'DSH rejected the request')
  end
  if output ~= '' then
    return output:sub(1, 600)
  end
  local stderr = vim.trim(obj.stderr or '')
  if stderr ~= '' then
    return stderr:sub(1, 600)
  end
  return ('curl exited with status %s'):format(tostring(obj.code))
end

local function curl_arguments(config, method, url, token, body)
  local args = {
    config.curl,
    '--noproxy', '*',
    '--silent',
    '--show-error',
    '--fail-with-body',
    '--max-time', tostring(math.max(1, math.ceil(config.timeout_ms / 1000))),
    '--request', method,
    '--header', 'Authorization: Bearer ' .. token,
  }
  if body then
    args[#args + 1] = '--header'
    args[#args + 1] = 'Content-Type: application/json'
    args[#args + 1] = '--data-binary'
    args[#args + 1] = '@-'
  end
  args[#args + 1] = url
  return args
end

local function configured_session_id()
  local session_id = M.config.session_id
  if not session_id or session_id == '' then
    session_id = vim.env.DSH_SESSION_ID
  end
  return session_id
end

function M.connect(session_id)
  local value = vim.trim(session_id or '')
  if value == '' then
    local current = configured_session_id()
    if current and current ~= '' then
      notify('session is ' .. current)
    else
      notify('no session is connected; use :ConnectDSH <SessionID>', vim.log.levels.WARN)
    end
    return
  end
  M.config.session_id = value
  notify('AskDSH will use session ' .. value)
end

local function send_context(context)
  local session_id = configured_session_id()
  if not session_id or session_id == '' then
    error('no session connected; run :ConnectDSH <SessionID> '
      .. '(copy it from DSH: session menu -> Copy Session ID)', 0)
  end

  local bridge = M._read_bridge()
  local req_id = request_id()
  local body = vim.json.encode({
    v = 1,
    sessionId = session_id,
    requestId = req_id,
    text = M._build_prompt(context),
  })
  local short_request = req_id:sub(1, 8)

  local ok, system_err = pcall(vim.system, curl_arguments(M.config, 'POST', bridge.url, bridge.token, body), {
    stdin = body,
    text = true,
  }, function(obj)
    vim.schedule(function()
      local response_ok, decoded = pcall(vim.json.decode, vim.trim(obj.stdout or ''))
      if obj.code == 0 and response_ok and type(decoded) == 'table' and decoded.ok then
        notify(('queued in DSH session %s (request %s)'):format(session_id, short_request))
      else
        notify(('send failed: %s'):format(error_from_response(obj)), vim.log.levels.ERROR)
      end
    end)
  end)
  if not ok then
    error(('could not start %s: %s'):format(M.config.curl, tostring(system_err)), 0)
  end
end

function M.ask(args)
  local ok, context = pcall(capture_context, args)
  if not ok then
    notify(tostring(context), vim.log.levels.ERROR)
    return
  end

  local function submit(question)
    context.question = question
    local submitted_ok, err = pcall(send_context, context)
    if not submitted_ok then
      notify(tostring(err), vim.log.levels.ERROR)
    end
  end

  if context.question == '' then
    vim.ui.input({ prompt = 'Ask DSH: ' }, function(input)
      if input == nil then return end
      local question = vim.trim(input)
      if question == '' then
        notify('empty question; nothing sent', vim.log.levels.WARN)
        return
      end
      submit(question)
    end)
  else
    submit(context.question)
  end
end

function M.status()
  local bridge_ok, bridge, path = pcall(M._read_bridge)
  if not bridge_ok then
    notify(tostring(bridge), vim.log.levels.ERROR)
    return
  end
  local url = bridge.statusUrl or bridge.url
  local ok, system_err = pcall(vim.system, curl_arguments(M.config, 'GET', url, bridge.token), { text = true }, function(obj)
    vim.schedule(function()
      local ok, decoded = pcall(vim.json.decode, vim.trim(obj.stdout or ''))
      if obj.code == 0 and ok and type(decoded) == 'table' and decoded.ok then
        notify(('bridge OK: %s (pid %s); session: %s; file: %s')
          :format(bridge.url, tostring(decoded.pid), configured_session_id() or '<not configured>', path))
      else
        notify(('status check failed: %s'):format(error_from_response(obj)), vim.log.levels.ERROR)
      end
    end)
  end)
  if not ok then
    error(('could not start %s: %s'):format(M.config.curl, tostring(system_err)), 0)
  end
end

return M
