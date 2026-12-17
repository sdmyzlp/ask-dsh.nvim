local root = assert(vim.env.ASK_DSH_TEST_ROOT)
local bridge_file = assert(vim.env.ASK_DSH_TEST_BRIDGE)
local file = assert(vim.env.ASK_DSH_TEST_FILE)
vim.opt.runtimepath:prepend(root)

local notifications = {}
vim.notify = function(message, level)
  notifications[#notifications + 1] = { message = message, level = level }
end

local ask_dsh = require('ask_dsh')
ask_dsh.setup({ bridge_file = bridge_file, timeout_ms = 3000 })

local function wait_for_notification(label)
  local ok = vim.wait(5000, function()
    return #notifications > 0
  end, 20)
  assert(ok, 'timed out waiting for notification: ' .. label)
  local notification = notifications[1]
  table.remove(notifications, 1)
  print(label .. ': ' .. notification.message)
  return notification
end

vim.cmd('edit ' .. vim.fn.fnameescape(file))
assert(vim.api.nvim_buf_line_count(0) == 5)

vim.cmd('ConnectDSH session-test')
local connected = wait_for_notification('CONNECT')
assert(connected.level == vim.log.levels.INFO, vim.inspect(connected))
assert(connected.message:find('AskDSH will use session session%-test'), connected.message)

vim.cmd('2,4AskDSH Why does this loop allocate?')
local first = wait_for_notification('FIRST')
assert(first.level == vim.log.levels.INFO, vim.inspect(first))
assert(first.message:find('queued in DSH session session%-test'), first.message)

-- Editing the buffer must not add its contents to the prompt; DSH reads the file.
vim.api.nvim_buf_set_lines(0, 1, 2, false, { 'two_changed = 22' })
vim.cmd('2,4AskDSH And what about now?')
local second = wait_for_notification('SECOND')
assert(second.level == vim.log.levels.INFO, vim.inspect(second))
assert(second.message:find('queued in DSH session session%-test'), second.message)

-- A DSH error body must become a visible error notification.
vim.cmd('1AskDSH FAIL')
local failed = wait_for_notification('FAILED')
assert(failed.level == vim.log.levels.ERROR, vim.inspect(failed))
assert(failed.message:find('boom from mock', 1, true), failed.message)

-- A missing session id is rejected before any request is sent.
-- ASK_DSH_SESSION is deliberately present in the environment here and must be ignored.
ask_dsh.setup({ bridge_file = bridge_file, timeout_ms = 3000 })
vim.cmd('1AskDSH No session')
local no_session = wait_for_notification('NO_SESSION')
assert(no_session.level == vim.log.levels.ERROR, vim.inspect(no_session))
assert(no_session.message:find('no session connected', 1, true), no_session.message)
assert(no_session.message:find(':ConnectDSH', 1, true), no_session.message)

-- Restore config and exercise the debug status command.
vim.cmd('ConnectDSH session-test')
wait_for_notification('CONNECT_AGAIN')
vim.cmd('AskDSHStatus')
local status = wait_for_notification('STATUS')
assert(status.level == vim.log.levels.INFO, vim.inspect(status))
assert(status.message:find('bridge OK', 1, true), status.message)
assert(status.message:find('session: session%-test'), status.message)

print('NEOVIM E2E OK')
