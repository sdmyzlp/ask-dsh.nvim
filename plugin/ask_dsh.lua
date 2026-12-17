if vim.g.loaded_ask_dsh == 1 then
  return
end
vim.g.loaded_ask_dsh = 1

require('ask_dsh')._install_command()
