const { resolveAdapterServer, serverContext } = require("./helpers/server-context");
const { stdioServer, managedServer } = require("../lib/server");
const resolveServerWithContext = (context, configuredPath) => {
  lumine.config.set(stdioServer.configuredPathKey, configuredPath);
  return resolveAdapterServer({ stdioServer }, context);
};
const resolveServer = (configuredPath, managedServer = null) =>
  resolveServerWithContext(serverContext({ rootPath: __dirname, managedServer }), configuredPath);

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
    expect(launch.command).toBe(process.execPath);
    expect(launch.args).toEqual(["--stdio"]);
  });

  it("falls back to the bundled server module", async () => {
    const launch = await resolveServer("");
    expect(launch.command).toBe(process.execPath);
    const bundled = require.resolve("vscode-langservers-extracted/bin/vscode-json-language-server");
    expect(launch.args).toEqual([bundled, "--stdio"]);
    expect(launch.env.ELECTRON_RUN_AS_NODE).toBe("1");
  });

  it("prefers a managed install over the bundled server", async () => {
    const managed = {
      modulePath: require.resolve("./helpers/server-context"),
      version: "9.9.9",
    };
    const launch = await resolveServer("", managed);
    expect(launch.args).toEqual([managed.modulePath, "--stdio"]);
    // Reported in the session details, so which copy is running is visible.
    expect(launch.version).toBe("9.9.9");
    expect((await resolveServer(process.execPath, managed)).command).toBe(process.execPath);
  });

  it("declares the bundled floor so uninstall falls back", () => {
    // The dependency is always present, so removing the managed copy returns to
    // a working server rather than to none.
    expect(managedServer.source).toBe("npm");
    expect(managedServer.bundled).toBe(true);
    expect(managedServer.module).toContain("node_modules/");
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
    expect(adapter.managedServer).toBeUndefined();
    expect(adapter.stdioServer.bundledModule).toEqual(jasmine.any(Function));

    const upgraded = registerAdapter({ supportsManagedNpmOverrides: true });
    try {
      expect(upgraded.adapter.managedServer.npmOverrides).toEqual(
        require("../package.json").overrides,
      );
    } finally {
      upgraded.disposable.dispose();
    }
  });

  it("registers JSON and JSONC with their protocol language IDs", async () => {
    expect(adapter.id).toBe("ide-json");
    expect(adapter.grammarScopes).toEqual(["source.json", "source.json.jsonc"]);
    expect(adapter.languageIdForScope("source.json")).toBe("json");
    expect(adapter.languageIdForScope("source.json.jsonc")).toBe("jsonc");
    expect(adapter.settingsKeyPaths).toEqual(["ide-json"]);
    expect(adapter.stdioServer.configuredPathKey).toBe("ide-json.serverPath");
    const launch = await resolveAdapterServer(adapter, serverContext({ rootPath: __dirname }));
    expect(launch.cwd).toBe(__dirname);
    expect(launch.transport).toBe("stdio");
  });

  it("declares the schema protocols and static formatter capability", () => {
    expect(adapter.getInitializationOptions()).toEqual({
      provideFormatter: true,
      handledSchemaProtocols: ["file", "http", "https"],
    });
    lumine.config.set("ide-json.features.format", false);
    expect(adapter.getInitializationOptions().provideFormatter).toBe(true);
    expect(adapter.getSettings().json.format.enable).toBe(true);
  });

  it("transcribes schemas, result limits and HTTP settings", () => {
    const schemas = [{ fileMatch: ["package.json"], url: "file:///schema.json" }];
    lumine.config.set("ide-json.json.schemas", schemas);
    lumine.config.set("ide-json.json.resultLimit", 123);
    lumine.config.set("ide-json.json.keepLines", true);
    lumine.config.set("ide-json.http.proxy", "http://proxy.test");
    lumine.config.set("ide-json.http.proxyStrictSSL", false);

    expect(adapter.getSettings().json).toEqual({
      validate: { enable: true },
      format: { enable: true },
      keepLines: { enable: true },
      schemas,
      resultLimit: 123,
    });
    expect(adapter.getSettings().http).toEqual({
      proxy: "http://proxy.test",
      proxyStrictSSL: false,
    });
    expect(adapter.getWorkspaceConfiguration).toBeUndefined();
  });

  it("drops only the comment report while comments are allowed", () => {
    const trailingComma = { message: "Trailing comma", code: 519, severity: 1 };
    const comment = { message: "Comments are not permitted in JSON.", code: 521, severity: 1 };
    const schema = { message: "Value is not accepted.", code: 1, severity: 1 };

    expect(lumine.config.get("ide-json.json.allowComments")).toBe(true);
    // The trailing comma keeps its error severity: the file is still JSON, and
    // only the one report the setting names is removed.
    expect(adapter.transformDiagnostics([comment, trailingComma, schema])).toEqual([
      trailingComma,
      schema,
    ]);

    lumine.config.set("ide-json.json.allowComments", false);
    expect(adapter.transformDiagnostics([comment, trailingComma, schema])).toEqual([
      comment,
      trailingComma,
      schema,
    ]);
  });

  it("keeps the client-only comment filter out of the restart contract", () => {
    expect(adapter.restartKeyPaths).toBeUndefined();
  });

  it("leaves schema validation available for grammar-scoped feature overrides", () => {
    expect(adapter.getSettings().json.validate.enable).toBe(true);
    lumine.config.set("ide-json.features.diagnostics", false);
    expect(adapter.getSettings().json.validate.enable).toBe(true);
  });

  it("offers switches for exactly the capabilities consumed by the editor", () => {
    const { configSchema } = require("../package.json");
    expect(Object.keys(configSchema.features.properties)).toEqual([
      "diagnostics",
      "autocomplete",
      "hover",
      "symbols",
      "format",
      "codeActions",
    ]);
  });

  it("describes the result limit and search keywords accurately", () => {
    const pkg = require("../package.json");
    expect(pkg.configSchema.json.properties.resultLimit.description).toBe(
      "Maximum document symbols returned for one document.",
    );
    expect(pkg.keywords.some((keyword) => pkg.name.includes(keyword))).toBe(false);
  });
});

describe("ide-json feature contracts", () => {
  const features = ["diagnostics", "autocomplete", "hover", "symbols", "format", "codeActions"];
  const definitions = require("../package.json").configSchema.features.properties;

  beforeEach(async () => {
    await lumine.packages.activatePackage("ide-json");
  });

  afterEach(async () => {
    for (const feature of features) lumine.config.unset(`ide-json.features.${feature}`);
    await lumine.packages.deactivatePackage("ide-json");
  });

  for (const feature of features) {
    it(`exposes ${feature} as an independent enabled-by-default switch`, () => {
      expect(definitions[feature].type).toBe("boolean");
      expect(definitions[feature].default).toBe(true);
      const keyPath = `ide-json.features.${feature}`;
      expect(lumine.config.get(keyPath)).toBe(true);
      lumine.config.set(keyPath, false);
      expect(lumine.config.get(keyPath)).toBe(false);
    });
  }
});

describe("ide-json shared server resolution", () => {
  afterEach(() => lumine.config.unset(stdioServer.configuredPathKey));

  it("uses the configured server without reading an invalid managed installation", async () => {
    const getManagedServer = jasmine
      .createSpy("getManagedServer")
      .and.throwError("The managed installation is corrupt.");
    const context = serverContext({ rootPath: __dirname, getManagedServer });
    const launch = await resolveServerWithContext(context, process.execPath);
    expect(launch.command).toBe(process.execPath);
    expect(launch.version).toBeUndefined();
    expect(getManagedServer).not.toHaveBeenCalled();
  });

  it("reports an invalid managed installation before considering the bundled server", async () => {
    const getManagedServer = jasmine
      .createSpy("getManagedServer")
      .and.throwError("The managed installation is corrupt.");
    const context = serverContext({ rootPath: __dirname, getManagedServer });
    await expectAsync(resolveServerWithContext(context, "")).toBeRejectedWithError(
      "The managed installation is corrupt.",
    );
    expect(getManagedServer).toHaveBeenCalledOnceWith();
  });

  it("preserves an unavailable selection as null", async () => {
    const resolver = { select: jasmine.createSpy("select").and.resolveTo(null) };
    expect(await resolveServerWithContext({ rootPath: __dirname, resolver }, "")).toBeNull();
  });
});
