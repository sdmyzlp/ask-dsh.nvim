local root = assert(vim.env.ASK_DSH_TEST_ROOT)
vim.opt.runtimepath:prepend(root)

local notifications = {}
vim.notify = function(message, level)
  notifications[#notifications + 1] = { message = message, level = level }
end

local ask_dsh = require('ask_dsh')
ask_dsh.setup({
  session_id = assert(vim.env.ASK_DSH_LIVE_SESSION),
  bridge_file = assert(vim.env.ASK_DSH_LIVE_BRIDGE),
  timeout_ms = 30000,
})

vim.cmd('edit ' .. vim.fn.fnameescape(assert(vim.env.ASK_DSH_LIVE_FILE)))
vim.cmd('1,4AskDSH ' .. assert(vim.env.ASK_DSH_LIVE_QUESTION))
assert(vim.wait(35000, function() return #notifications > 0 end, 50),
  'timed out waiting for DSH acceptance')
print('LIVE_NOTIFY: ' .. notifications[1].message)
assert(notifications[1].message:find('queued in DSH session', 1, true),
  notifications[1].message)

vim.cmd('AskDSHStatus')
assert(vim.wait(10000, function() return #notifications > 1 end, 50),
  'timed out waiting for status')
print('LIVE_STATUS: ' .. notifications[2].message)
assert(notifications[2].message:find('bridge OK', 1, true), notifications[2].message)
print('LIVE NEOVIM OK')
