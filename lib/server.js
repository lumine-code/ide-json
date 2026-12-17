const { overrides } = require("../package.json");

const serverModule = "vscode-langservers-extracted/bin/vscode-json-language-server";

exports.managedServer = {
  source: "npm",
  displayName: "JSON Language Server",
  packages: ["vscode-langservers-extracted"],
  npmOverrides: overrides,
  module: `node_modules/${serverModule}`,
  bundled: true,
};

exports.stdioServer = {
  configuredPathKey: "ide-json.serverPath",
  bundledModule: () => require.resolve(serverModule),
  args: ["--stdio"],
  allowShellWrapper: true,
};
