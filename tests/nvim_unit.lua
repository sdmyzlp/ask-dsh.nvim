local script = debug.getinfo(1, 'S').source:sub(2)
local root = vim.fs.dirname(vim.fs.dirname(script))
vim.opt.runtimepath:prepend(root)

local ask_dsh = require('ask_dsh')
local failures = 0

local function test(name, fn)
  local ok, err = pcall(fn)
  if ok then
    print('ok - ' .. name)
  else
    failures = failures + 1
    print('not ok - ' .. name .. '\n' .. tostring(err))
  end
end

test('builds a prompt with only the question, file path, and line range', function()
  local prompt = ask_dsh._build_prompt({
    question = 'Why does this loop allocate?',
    path = '/home/user/project/moe.py',
    line_start = 42,
    line_end = 57,
  })
  assert(prompt == table.concat({
    'Why does this loop allocate?',
    '',
    'File: /home/user/project/moe.py',
    'Lines: 42-57',
  }, '\n'), prompt)
end)

test('uses one line number for a single-line selection', function()
  local prompt = ask_dsh._build_prompt({
    question = 'Check this',
    path = '/tmp/x.lua',
    line_start = 7,
    line_end = 7,
  })
  assert(prompt == 'Check this\n\nFile: /tmp/x.lua\nLines: 7', prompt)
end)

test('reads a v1 discovery file and reports its path', function()
  local path = vim.fn.tempname() .. '.json'
  vim.fn.writefile({
    '{"version":1,"url":"http://127.0.0.1:1234/__ask-dsh/v1/prompt","token":"abc"}',
  }, path)
  ask_dsh.setup({ bridge_file = path })
  local bridge, read_path = ask_dsh._read_bridge()
  assert(bridge.url == 'http://127.0.0.1:1234/__ask-dsh/v1/prompt')
  assert(bridge.token == 'abc')
  assert(read_path == path)
  assert(vim.fn.exists(':AskDSH') == 2)
  assert(vim.fn.exists(':AskDSHStatus') == 2)
  assert(vim.fn.exists(':ConnectDSH') == 2)
end)

test('ConnectDSH selects the session used by later commands', function()
  local notifications = {}
  local original_notify = vim.notify
  vim.notify = function(message)
    notifications[#notifications + 1] = message
  end
  local ok, err = pcall(function()
    ask_dsh.setup({})
    vim.cmd('ConnectDSH session-from-command')
    assert(ask_dsh.config.session_id == 'session-from-command')
    assert(notifications[#notifications]:find('AskDSH will use session session%-from%-command'), notifications[#notifications])
  end)
  vim.notify = original_notify
  if not ok then error(err) end
end)

test('reports a missing bridge file instead of silently sending', function()
  local path = vim.fn.tempname() .. '-missing.json'
  ask_dsh.setup({ bridge_file = path })
  local ok, err = pcall(ask_dsh._read_bridge)
  assert(not ok)
  assert(tostring(err):find('bridge file not found', 1, true), tostring(err))
  assert(tostring(err):find(path, 1, true), tostring(err))
end)

if failures > 0 then
  error(('%d test(s) failed'):format(failures))
end
print('ALL NEOVIM UNIT TESTS PASSED')
