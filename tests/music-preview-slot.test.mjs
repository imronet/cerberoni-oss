import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

function source(name) {
  return ts.createSourceFile(name, readFileSync(new URL(`../app/${name}`, import.meta.url), "utf8"),
    ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
}

function find(node, predicate) {
  if (predicate(node)) return node;
  return ts.forEachChild(node, (child) => find(child, predicate));
}

function jsx(node, name) {
  return find(node, (child) => (ts.isJsxOpeningElement(child) || ts.isJsxSelfClosingElement(child)) &&
    child.tagName.getText() === name);
}

function prop(node, name) {
  return node.attributes.properties.find((attribute) => attribute.name?.getText() === name)?.initializer;
}

test("Muse always mounts its welcome in the intro and sends prepared orders to the primary slot", () => {
  const dashboard = jsx(source("music-panel.tsx"), "MusicDashboard");
  const intro = prop(dashboard, "intro").expression;
  assert.ok(ts.isJsxSelfClosingElement(intro));
  assert.equal(intro.tagName.getText(), "WorkspaceWelcome");
  assert.equal(prop(intro, "title").expression.getText(), "BRAND.musicWelcome");
  const transient = prop(dashboard, "transient");
  assert.ok(jsx(transient, "MusicCatalogResults"));
  const prepared = jsx(transient, "MusicPreparedOrder");
  assert.equal(prop(prepared, "onDismiss").expression.getText(), "dismissTransient");

  const mosaic = jsx(source("music-dashboard.tsx"), "WorkspaceMosaic");
  assert.equal(prop(mosaic, "intro").expression.getText(), "intro");
  const primary = prop(mosaic, "primary").expression;
  assert.equal(primary.operatorToken.kind, ts.SyntaxKind.QuestionQuestionToken);
  assert.equal(primary.left.getText(), "transient");
  assert.equal(prop(jsx(primary.right, "WorkspaceCard"), "title").expression.getText(), "t.music.recentSubmissions");
});

test("prepared orders use the dismissible stream and keep the composer link in its slot", () => {
  const preview = find(source("music-preview.tsx"), (node) => ts.isFunctionDeclaration(node) && node.name?.text === "MusicPreparedOrder");
  const card = jsx(preview, "WorkspaceCard");
  assert.equal(prop(card, "variant").text, "stream");
  assert.match(prop(card, "dismiss").getText(), /onDismiss\(\)/);
  assert.ok(jsx(preview, "MusicPreview").attributes.properties.some((attribute) => attribute.name?.text === "withAudio"));

  const panel = source("music-panel.tsx");
  const declaration = (name) => find(panel, (node) => ts.isVariableDeclaration(node) && node.name.getText() === name);
  assert.equal(declaration("url").initializer.getText(), "preparedUrl ?? query");
  assert.match(declaration("showPrepared").getText(), /setQuery\(""\)/);
  const dismiss = find(panel, (node) => ts.isFunctionDeclaration(node) && node.name?.text === "dismissTransient");
  assert.match(dismiss.body.getText(), /removeMusicHandoff\(\)/);
  assert.match(dismiss.body.getText(), /clearSlot\(\)/);
});
