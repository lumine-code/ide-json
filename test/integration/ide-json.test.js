const { describe, afterEach, it, beforeEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const specDirectory = require("node:path").resolve(__dirname, "../../spec");
const { resolveAdapterServer, serverContext } = require("../../spec/helpers/server-context");
const { stdioServer, managedServer } = require("../../lib/server");
const resolveServerWithContext = (context, configuredPath) => {
  lumine.config.set(stdioServer.configuredPathKey, configuredPath);
  return resolveAdapterServer({ stdioServer }, context);
};
const resolveServer = (configuredPath, managedServer = null) =>
  resolveServerWithContext(
    serverContext({ rootPath: specDirectory, managedServer }),
    configuredPath,
  );

const registerAdapter = (overrides = {}) => {
  let adapter;
  const main = lumine.packages.getActivePackage("ide-json").mainModule;
  const disposable = main.consumeIde({
    registerAdapter(registered) {
      adapter = registered;
      return { dispose() {} };
    },
    getSessions: () => [],
    restart: async () => {},
    ...overrides,
  });
  return { adapter, disposable };
};

describe("ide-json server resolution", () => {
  afterEach(() => lumine.config.unset(stdioServer.configuredPathKey));

  it("prefers the configured path", async () => {
    const launch = await resolveServer(process.execPath);
    assert.equal(launch.command, process.execPath);
    assert.deepEqual(launch.args, ["--stdio"]);
  });

  it("falls back to the bundled server module", async () => {
    const launch = await resolveServer("");
    assert.equal(launch.command, process.execPath);
    const bundled = require.resolve("vscode-langservers-extracted/bin/vscode-json-language-server");
    assert.deepEqual(launch.args, [bundled, "--stdio"]);
    assert.equal(launch.env.ELECTRON_RUN_AS_NODE, "1");
  });

  it("prefers a managed install over the bundled server", async () => {
    const managed = {
      modulePath: require.resolve("../../spec/helpers/server-context"),
      version: "9.9.9",
    };
    const launch = await resolveServer("", managed);
    assert.deepEqual(launch.args, [managed.modulePath, "--stdio"]);
    // Reported in the session details, so which copy is running is visible.
    assert.equal(launch.version, "9.9.9");
    assert.equal((await resolveServer(process.execPath, managed)).command, process.execPath);
  });

  it("declares the bundled floor so uninstall falls back", () => {
    // The dependency is always present, so removing the managed copy returns to
    // a working server rather than to none.
    assert.equal(managedServer.source, "npm");
    assert.equal(managedServer.bundled, true);
    assert.ok(managedServer.module.includes("node_modules/"));
  });
});

describe("ide-json adapter", () => {
  let adapter;
  let disposable;

  beforeEach(async () => {
    await lumine.packages.activatePackage("ide-json");
    ({ adapter, disposable } = registerAdapter());
  });

  afterEach(async () => {
    disposable.dispose();
    await lumine.packages.deactivatePackage("ide-json");
  });

  it("requires managed npm override support to register a managed server", () => {
    assert.equal(adapter.managedServer, undefined);
    assert.ok(typeof adapter.stdioServer.bundledModule === "function");

    const upgraded = registerAdapter({ supportsManagedNpmOverrides: true });
    try {
      assert.deepEqual(
        upgraded.adapter.managedServer.npmOverrides,
        require("../../package.json").overrides,
      );
    } finally {
      upgraded.disposable.dispose();
    }
  });

  it("registers JSON and JSONC with their protocol language IDs", async () => {
    assert.equal(adapter.id, "ide-json");
    assert.deepEqual(adapter.grammarScopes, ["source.json", "source.json.jsonc"]);
    assert.equal(adapter.languageIdForScope("source.json"), "json");
    assert.equal(adapter.languageIdForScope("source.json.jsonc"), "jsonc");
    assert.deepEqual(adapter.settingsKeyPaths, ["ide-json"]);
    assert.equal(adapter.stdioServer.configuredPathKey, "ide-json.serverPath");
    const launch = await resolveAdapterServer(adapter, serverContext({ rootPath: specDirectory }));
    assert.equal(launch.cwd, specDirectory);
    assert.equal(launch.transport, "stdio");
  });

  it("declares the schema protocols and static formatter capability", () => {
    assert.deepEqual(adapter.getInitializationOptions(), {
      provideFormatter: true,
      handledSchemaProtocols: ["file", "http", "https"],
    });
    lumine.config.set("ide-json.features.format", false);
    assert.equal(adapter.getInitializationOptions().provideFormatter, true);
    assert.equal(adapter.getSettings().json.format.enable, true);
  });

  it("transcribes schemas, result limits and HTTP settings", () => {
    const schemas = [{ fileMatch: ["package.json"], url: "file:///schema.json" }];
    lumine.config.set("ide-json.json.schemas", schemas);
    lumine.config.set("ide-json.json.resultLimit", 123);
    lumine.config.set("ide-json.json.keepLines", true);
    lumine.config.set("ide-json.http.proxy", "http://proxy.test");
    lumine.config.set("ide-json.http.proxyStrictSSL", false);

    assert.deepEqual(adapter.getSettings().json, {
      validate: { enable: true },
      format: { enable: true },
      keepLines: { enable: true },
      schemas,
      resultLimit: 123,
    });
    assert.deepEqual(adapter.getSettings().http, {
      proxy: "http://proxy.test",
      proxyStrictSSL: false,
    });
    assert.equal(adapter.getWorkspaceConfiguration, undefined);
  });

  it("drops only the comment report while comments are allowed", () => {
    const trailingComma = { message: "Trailing comma", code: 519, severity: 1 };
    const comment = { message: "Comments are not permitted in JSON.", code: 521, severity: 1 };
    const schema = { message: "Value is not accepted.", code: 1, severity: 1 };

    assert.equal(lumine.config.get("ide-json.json.allowComments"), true);
    // The trailing comma keeps its error severity: the file is still JSON, and
    // only the one report the setting names is removed.
    assert.deepEqual(adapter.transformDiagnostics([comment, trailingComma, schema]), [
      trailingComma,
      schema,
    ]);

    lumine.config.set("ide-json.json.allowComments", false);
    assert.deepEqual(adapter.transformDiagnostics([comment, trailingComma, schema]), [
      comment,
      trailingComma,
      schema,
    ]);
  });

  it("keeps the client-only comment filter out of the restart contract", () => {
    assert.equal(adapter.restartKeyPaths, undefined);
  });

  it("leaves schema validation available for grammar-scoped feature overrides", () => {
    assert.equal(adapter.getSettings().json.validate.enable, true);
    lumine.config.set("ide-json.features.diagnostics", false);
    assert.equal(adapter.getSettings().json.validate.enable, true);
  });

  it("offers switches for exactly the capabilities consumed by the editor", () => {
    const { configSchema } = require("../../package.json");
    assert.deepEqual(Object.keys(configSchema.features.properties), [
      "diagnostics",
      "autocomplete",
      "hover",
      "symbols",
      "format",
      "codeActions",
    ]);
  });

  it("describes the result limit and search keywords accurately", () => {
    const pkg = require("../../package.json");
    assert.equal(
      pkg.configSchema.json.properties.resultLimit.description,
      "Maximum document symbols returned for one document.",
    );
    assert.equal(
      pkg.keywords.some((keyword) => pkg.name.includes(keyword)),
      false,
    );
  });
});

describe("ide-json feature contracts", () => {
  const features = ["diagnostics", "autocomplete", "hover", "symbols", "format", "codeActions"];
  const definitions = require("../../package.json").configSchema.features.properties;

  beforeEach(async () => {
    await lumine.packages.activatePackage("ide-json");
  });

  afterEach(async () => {
    for (const feature of features) lumine.config.unset(`ide-json.features.${feature}`);
    await lumine.packages.deactivatePackage("ide-json");
  });

  for (const feature of features) {
    it(`exposes ${feature} as an independent enabled-by-default switch`, () => {
      assert.equal(definitions[feature].type, "boolean");
      assert.equal(definitions[feature].default, true);
      const keyPath = `ide-json.features.${feature}`;
      assert.equal(lumine.config.get(keyPath), true);
      lumine.config.set(keyPath, false);
      assert.equal(lumine.config.get(keyPath), false);
    });
  }
});

describe("ide-json shared server resolution", () => {
  afterEach(() => lumine.config.unset(stdioServer.configuredPathKey));

  it("uses the configured server without reading an invalid managed installation", async () => {
    const getManagedServer = mock.fn(() => {
      throw new Error("The managed installation is corrupt.");
    });
    const context = serverContext({ rootPath: specDirectory, getManagedServer });
    const launch = await resolveServerWithContext(context, process.execPath);
    assert.equal(launch.command, process.execPath);
    assert.equal(launch.version, undefined);
    assert.equal(getManagedServer.mock.callCount(), 0);
  });

  it("reports an invalid managed installation before considering the bundled server", async () => {
    const getManagedServer = mock.fn(() => {
      throw new Error("The managed installation is corrupt.");
    });
    const context = serverContext({ rootPath: specDirectory, getManagedServer });
    await assert.rejects(resolveServerWithContext(context, ""), {
      message: "The managed installation is corrupt.",
    });
    assert.deepEqual(
      getManagedServer.mock.calls.map((call) => call.arguments),
      [[]],
    );
  });

  it("preserves an unavailable selection as null", async () => {
    const resolver = { select: mock.fn(async () => null) };
    assert.equal(await resolveServerWithContext({ rootPath: specDirectory, resolver }, ""), null);
  });
});
