const path = require("path");

// Specs use the current client generation without coupling adapter runtime
// code to a sibling repository or a pinned package dependency.
const serverResolverModule = () =>
  require(path.join(lumine.packages.resolvePackagePath("ide"), "lib", "server-resolver"));

const serverContext = (overrides = {}) => {
  const { managedServer = null, getManagedServer = () => managedServer, ...context } = overrides;
  const { createServerResolver } = serverResolverModule();
  let read = false;
  let install;
  let error;
  return {
    rootPath: process.cwd(),
    ...context,
    resolver: createServerResolver(),
    getManagedServer() {
      if (!read) {
        read = true;
        try {
          install = getManagedServer();
        } catch (failure) {
          error = failure;
        }
      }
      if (error) throw error;
      return install;
    },
  };
};

const resolveAdapterServer = (adapter, context) =>
  serverResolverModule().resolveAdapterServer(adapter, context);

module.exports = { resolveAdapterServer, serverContext };
