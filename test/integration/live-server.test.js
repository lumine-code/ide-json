const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const main = require("../../lib/main");
const {
  LiveLspClient,
  fileUri,
  position,
  positionParams,
} = require("../../spec/helpers/live-lsp-client");

const registerAdapter = () => {
  let adapter;
  const disposable = main.consumeIde({
    registerAdapter(registered) {
      adapter = registered;
      return { dispose() {} };
    },
    getSessions: () => [],
    restart: async () => {},
  });
  return { adapter, disposable };
};

// The server returns minimal whitespace edits rather than one document-wide
// replacement, so what it did to a comment is only visible once they are applied.
const applyEdits = (text, edits) => {
  const offsets = text
    .split("\n")
    .reduce((all, line) => [...all, all.at(-1) + line.length + 1], [0]);
  const offsetAt = ({ line, character }) => offsets[line] + character;
  return [...edits]
    .sort((a, b) => offsetAt(b.range.start) - offsetAt(a.range.start))
    .reduce(
      (out, { range, newText }) =>
        out.slice(0, offsetAt(range.start)) + newText + out.slice(offsetAt(range.end)),
      text,
    );
};

describe("ide-json bundled server", () => {
  let adapter, client, disposable, rootPath;

  beforeEach(
    async () => {
      await lumine.packages.activatePackage("ide-json");
      ({ adapter, disposable } = registerAdapter());
      rootPath = fs.mkdtempSync(path.join(os.tmpdir(), "ide-json-live-"));
      client = new LiveLspClient(adapter, rootPath);
    },
    { timeout: 20000 },
  );

  afterEach(
    async () => {
      await client.stop();
      disposable.dispose();
      fs.rmSync(rootPath, { recursive: true, force: true });
      await lumine.packages.deactivatePackage("ide-json");
    },
    { timeout: 20000 },
  );

  it(
    "exercises every advertised capability and the document lifecycle",
    { timeout: 20000 },
    async () => {
      const schemaPath = path.join(rootPath, "fixture.schema.json");
      fs.writeFileSync(
        schemaPath,
        JSON.stringify({
          type: "object",
          properties: {
            $ref: { type: "string" },
            theme: { enum: ["light", "dark"], description: "Selected theme." },
            accent: { type: "string", format: "color-hex", description: "Accent color." },
          },
          required: ["theme"],
          additionalProperties: false,
        }),
      );
      lumine.config.set("ide-json.json.schemas", [
        { fileMatch: ["fixture.json"], url: fileUri(schemaPath) },
      ]);

      const filePath = path.join(rootPath, "fixture.json");
      const source = [
        "{",
        '  "$ref": "#/theme",',
        '  "theme": "l",',
        '  "accent": "#ff0000",',
        '  "extra": true,',
        "}",
      ].join("\n");
      fs.writeFileSync(filePath, source);
      const uri = fileUri(filePath);
      const { capabilities } = await client.start();
      client.open(uri, "json", source);

      assert.notEqual(capabilities.diagnosticProvider, undefined);
      assert.notEqual(capabilities.completionProvider, undefined);
      assert.equal(capabilities.hoverProvider, true);
      assert.equal(capabilities.documentSymbolProvider, true);
      assert.equal(capabilities.documentFormattingProvider, true);
      assert.equal(capabilities.documentRangeFormattingProvider, true);
      assert.notEqual(capabilities.colorProvider, undefined);
      assert.equal(capabilities.foldingRangeProvider, true);
      assert.equal(capabilities.selectionRangeProvider, true);
      assert.notEqual(capabilities.documentLinkProvider, undefined);
      assert.equal(capabilities.codeActionProvider, true);

      const completion = await client.request(
        "textDocument/completion",
        positionParams(uri, 2, 13),
      );
      assert.ok(completion.items.map(({ label }) => label).includes('"light"'));

      const hover = await client.request("textDocument/hover", positionParams(uri, 2, 4));
      assert.ok(hover.contents.join(" ").includes("Selected theme"));

      const symbols = await client.request("textDocument/documentSymbol", {
        textDocument: { uri },
      });
      assert.ok(symbols.map(({ name }) => name).includes("theme"));

      const edits = await client.request("textDocument/formatting", {
        textDocument: { uri },
        options: { tabSize: 4, insertSpaces: true },
      });
      assert.equal(
        edits.some(({ newText }) => newText.includes("    ")),
        true,
      );

      const rangeEdits = await client.request("textDocument/rangeFormatting", {
        textDocument: { uri },
        range: { start: position(0, 0), end: position(5, 1) },
        options: { tabSize: 4, insertSpaces: true },
      });
      assert.ok(rangeEdits.length > 0);

      const colors = await client.request("textDocument/documentColor", {
        textDocument: { uri },
      });
      assert.equal(colors.length, 1);
      assert.deepEqual(colors[0].color, { red: 1, green: 0, blue: 0, alpha: 1 });
      const presentations = await client.request("textDocument/colorPresentation", {
        textDocument: { uri },
        color: colors[0].color,
        range: colors[0].range,
      });
      assert.ok(presentations.map(({ label }) => label).includes("#ff0000"));

      const folding = await client.request("textDocument/foldingRange", {
        textDocument: { uri },
      });
      assert.equal(folding[0].kind, "object");

      const selection = await client.request("textDocument/selectionRange", {
        textDocument: { uri },
        positions: [position(2, 12)],
      });
      assert.notEqual(selection[0].parent.parent, undefined);

      const links = await client.request("textDocument/documentLink", {
        textDocument: { uri },
      });
      assert.ok(links[0].target.includes("#3,12"));

      const actions = await client.request("textDocument/codeAction", {
        textDocument: { uri },
        range: { start: position(0, 0), end: position(5, 1) },
        context: { diagnostics: [] },
      });
      assert.ok(actions.map(({ title }) => title).includes("Sort JSON"));

      const diagnostics = await client.request("textDocument/diagnostic", {
        textDocument: { uri },
      });
      assert.equal(diagnostics.kind, "full");
      assert.ok(
        diagnostics.items
          .map(({ message }) => message)
          .join("\n")
          .includes("Value is not accepted"),
      );
      assert.ok(
        diagnostics.items
          .map(({ message }) => message)
          .join("\n")
          .includes("Property extra is not allowed"),
      );
      assert.ok(diagnostics.items.map(({ message }) => message).includes("Trailing comma"));

      const fixed = source
        .replace('"l"', '"light"')
        .replace('  "extra": true,\n', "")
        .replace('"#ff0000",', '"#ff0000"');
      client.change(uri, fixed);
      const cleared = await client.request("textDocument/diagnostic", {
        textDocument: { uri },
      });
      assert.deepEqual(cleared.items, []);

      client.closeDocument(uri);
      const closed = await client.request("textDocument/diagnostic", {
        textDocument: { uri },
      });
      assert.deepEqual(closed.items, []);
    },
  );

  it("filters the comment report a strict .json document earns", { timeout: 20000 }, async () => {
    // Announced as JSON, because it is JSON: the server reports the comment and
    // keeps the trailing comma an error, and only the first of those is dropped.
    const filePath = path.join(rootPath, "config.json");
    const source = ["{", "  // a comment", '  "enabled": true,', "}"].join("\n");
    fs.writeFileSync(filePath, source);
    const uri = fileUri(filePath);
    await client.start();
    client.open(uri, "json", source);

    const report = await client.request("textDocument/diagnostic", {
      textDocument: { uri },
    });
    assert.deepEqual(
      report.items.map(({ message, code, severity }) => ({ message, code, severity })),
      [
        { message: "Trailing comma", code: 519, severity: 1 },
        { message: "Comments are not permitted in JSON.", code: 521, severity: 1 },
      ],
    );

    // 521 is the code the adapter filters on; nothing else carries it.
    assert.deepEqual(
      adapter.transformDiagnostics(report.items).map(({ message }) => message),
      ["Trailing comma"],
    );
  });

  it("formats a .json document without disturbing its comments", { timeout: 20000 }, async () => {
    // Why the comments are left in the text the server sees: it formats them
    // correctly, and a document with them hidden comes back without them.
    const filePath = path.join(rootPath, "formatted.json");
    const source = ["{", "// a comment", '    "enabled":true', "}"].join("\n");
    fs.writeFileSync(filePath, source);
    const uri = fileUri(filePath);
    await client.start();
    client.open(uri, "json", source);

    const edits = await client.request("textDocument/formatting", {
      textDocument: { uri },
      options: { tabSize: 2, insertSpaces: true },
    });
    assert.equal(
      applyEdits(source, edits),
      ["{", "  // a comment", '  "enabled": true', "}"].join("\n"),
    );
  });

  it(
    "accepts JSONC comments and reports its non-strict trailing-comma warning",
    { timeout: 20000 },
    async () => {
      const filePath = path.join(rootPath, "settings.jsonc");
      const source = ["{", "  // retained comment", '  "enabled": true,', "}"].join("\n");
      fs.writeFileSync(filePath, source);
      const uri = fileUri(filePath);
      await client.start();
      client.open(uri, "jsonc", source);

      const diagnostics = await client.request("textDocument/diagnostic", {
        textDocument: { uri },
      });
      assert.equal(diagnostics.items.length, 1);
      assert.equal(diagnostics.items[0].message, "Trailing comma");
      assert.equal(diagnostics.items[0].source, "jsonc");
      assert.equal(diagnostics.items[0].severity, 2);
      const symbols = await client.request("textDocument/documentSymbol", {
        textDocument: { uri },
      });
      assert.equal(symbols[0].name, "enabled");
    },
  );
});
