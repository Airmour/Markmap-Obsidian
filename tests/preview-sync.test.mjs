import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { build } from 'esbuild';

// Exercise the plugin's workspace events without an Obsidian installation.
class TFile {
  constructor(path) {
    this.path = path;
    this.extension = 'md';
  }
}

class MarkdownView {
  constructor(path, markdown) {
    this.file = new TFile(path);
    this.editor = { getValue: () => markdown };
  }
}

class ItemView {
  constructor(leaf) {
    this.app = leaf.app;
  }
  async setState() {}
}

class Plugin {
  registerView(type, factory) { this.createPreview = factory; }
  registerEvent() {}
  addCommand() {}
}

class MockMarkmap {
  constructor(svg, options) {
    this.svg = svg;
    this.options = options ? { ...options } : options;
    this.setOptionsCalls = [];
  }
  setOptions(options) {
    const normalized = options ? { ...options } : options;
    this.options = normalized;
    this.setOptionsCalls.push(normalized);
  }
  setTree(tree) {
    this.tree = tree;
  }
  fit() {}
  destroy() {}
}

function createDocument(classes = []) {
  const classSet = new Set(classes);
  return {
    body: {
      classList: {
        add: (...names) => names.forEach((name) => classSet.add(name)),
        remove: (...names) => names.forEach((name) => classSet.delete(name)),
        contains: (name) => classSet.has(name),
      },
    },
  };
}

function createElement(ownerDocument) {
  return {
    ownerDocument,
    text: '',
    empty() {},
    addClass() {},
    setAttribute() {},
    addEventListener() {},
    setText(text) {
      this.text = text;
    },
    createDiv() {
      return createElement(ownerDocument);
    },
    createSpan() {
      return createElement(ownerDocument);
    },
    createEl() {
      return createElement(ownerDocument);
    },
    createSvg() {
      return createElement(ownerDocument);
    },
  };
}

const bundle = await build({
  entryPoints: ['src/main.ts'],
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  packages: 'external',
});
const module = { exports: {} };
vm.runInNewContext(bundle.outputFiles[0].text, {
  module,
  exports: module.exports,
  window: { setTimeout, clearTimeout },
  require(name) {
    if (name === 'obsidian') {
      return { ItemView, MarkdownView, Plugin, TFile, Notice: class {} };
    }
    if (name === '@markmap/parse') return { parse: (text) => ({ root: text }) };
    if (name === '@markmap/view') return { Markmap: MockMarkmap };
    throw new Error(`Unexpected dependency: ${name}`);
  },
});

async function setup() {
  const events = new Map();
  const vaultEvents = new Map();
  const previews = [];
  let ready;
  const workspace = {
    activeView: null,
    getActiveViewOfType: (type) =>
      workspace.activeView instanceof type ? workspace.activeView : null,
    getLeavesOfType: (type) => type === 'markmap-preview' ? previews : [],
    onLayoutReady: (callback) => { ready = callback; },
    on: (name, callback) => { events.set(name, callback); },
  };
  const app = {
    workspace,
    vault: {
      on: (name, callback) => { vaultEvents.set(name, callback); },
      getAbstractFileByPath: (path) => new TFile(path),
      cachedRead: async () => '# Saved content',
    },
  };
  const plugin = new module.exports.default();
  plugin.app = app;
  await plugin.onload();
  function addPreview() {
    const view = plugin.createPreview({ app });
    // Record render output while avoiding DOM and Markmap layout internals.
    view.svg = {};
    view.statusEl = { setText: (text) => { view.status = text; } };
    view.map = {
      setTree: (tree) => { view.rendered = tree; },
      fit() {},
      destroy() {},
    };
    previews.push({ view });
    return view;
  }
  async function openPreview(ownerDocument = createDocument()) {
    const view = plugin.createPreview({ app });
    view.contentEl = createElement(ownerDocument);
    previews.push({ view });
    await view.onOpen();
    return view;
  }
  return { app, workspace, plugin, events, vaultEvents, previews, addPreview,
    openPreview, ready: () => ready() };
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function deferVaultRead(app) {
  const read = deferred();
  const started = deferred();
  app.vault.cachedRead = () => {
    started.resolve();
    return read.promise;
  };
  return { ...read, started: started.promise };
}

test('file-open follows a different file in the same editor, including unsaved text', async () => {
  const { workspace, events, addPreview } = await setup();
  const preview = addPreview();
  preview.setSource('A.md', '# A');
  workspace.activeView = new MarkdownView('B.md', '# B unsaved');
  events.get('file-open')(workspace.activeView.file);
  assert.equal(preview.getState().filePath, 'B.md');
  assert.equal(preview.rendered, '# B unsaved');
  assert.equal(preview.status, 'B.md');
});

test('switching existing Markdown tabs updates every open preview', async () => {
  const { workspace, events, addPreview } = await setup();
  const previews = [addPreview(), addPreview()];
  for (const [path, text] of [['B.md', '# B'], ['A.md', '# A']]) {
    workspace.activeView = new MarkdownView(path, text);
    events.get('active-leaf-change')({ view: workspace.activeView });
    for (const preview of previews) {
      assert.equal(preview.getState().filePath, path);
      assert.equal(preview.rendered, text);
    }
  }
});

test('layout restoration follows the active note', async () => {
  const { workspace, addPreview, ready } = await setup();
  const preview = addPreview();
  preview.setSource('Old.md', '# Old');
  workspace.activeView = new MarkdownView('Current.md', '# Current');
  ready();
  assert.equal(preview.rendered, '# Current');
  assert.equal(preview.getState().filePath, 'Current.md');
});

test('non-Markdown focus preserves the preview, and switching never creates a pane', async () => {
  const { workspace, events, previews, addPreview } = await setup();
  workspace.activeView = new MarkdownView('A.md', '# A');
  events.get('file-open')(workspace.activeView.file);
  assert.equal(previews.length, 0);
  const preview = addPreview();
  preview.setSource('A.md', '# A');
  for (const activeView of [preview, null, {}]) {
    workspace.activeView = activeView;
    events.get('active-leaf-change')(null);
    events.get('file-open')(null);
    assert.equal(preview.rendered, '# A');
  }
});

test('an old state read cannot overwrite a newly selected file', async () => {
  const { app, workspace, events, addPreview } = await setup();
  const preview = addPreview();
  const read = deferVaultRead(app);
  const restoring = preview.setState({ filePath: 'A.md' }, {});
  await read.started;
  workspace.activeView = new MarkdownView('B.md', '# B');
  events.get('file-open')(workspace.activeView.file);
  read.resolve('# Stale A');
  await restoring;
  assert.equal(preview.getState().filePath, 'B.md');
  assert.equal(preview.rendered, '# B');
});

test('switching away and back rejects old reads even when the path matches again', async () => {
  const { app, addPreview } = await setup();
  const preview = addPreview();
  const read = deferVaultRead(app);
  const restoring = preview.setState({ filePath: 'A.md' }, {});
  await read.started;
  preview.setSource('B.md', '# B');
  preview.setSource('A.md', '# Current A');
  read.resolve('# Stale A');
  await restoring;
  assert.equal(preview.rendered, '# Current A');
});

test('editor changes take precedence over pending saved content reads', async () => {
  const { app, events, addPreview } = await setup();
  const preview = addPreview();
  const read = deferVaultRead(app);
  const restoring = preview.setState({ filePath: 'A.md' }, {});
  await read.started;
  const editor = new MarkdownView('A.md', '# Unsaved A');
  events.get('editor-change')(editor.editor, editor);
  read.resolve('# Saved A');
  await restoring;
  assert.equal(preview.markdown, '# Unsaved A');
  await preview.onClose();
});

test('a pending vault modification cannot overwrite the preview after switching files', async () => {
  const { app, vaultEvents, addPreview } = await setup();
  const preview = addPreview();
  preview.setSource('A.md', '# A');
  const read = deferred();
  app.vault.cachedRead = () => read.promise;
  const modifying = vaultEvents.get('modify')(new TFile('A.md'));
  preview.setSource('B.md', '# B');
  read.resolve('# Modified A');
  await modifying;
  assert.equal(preview.rendered, '# B');
  assert.equal(preview.markdown, '# B');
});

test('closing a preview invalidates its pending state read', async () => {
  const { app, addPreview } = await setup();
  const preview = addPreview();
  preview.setSource('A.md', '# A');
  const read = deferVaultRead(app);
  const restoring = preview.setState({ filePath: 'A.md' }, {});
  await read.started;
  await preview.onClose();
  read.resolve('# Late read');
  await restoring;
  assert.equal(preview.markdown, '# A');
});

test('a newer source also supersedes state restoration before its initial await completes', async () => {
  const { addPreview } = await setup();
  const preview = addPreview();
  const restoring = preview.setState({ filePath: 'A.md' }, {});
  preview.setSource('B.md', '# B');
  await restoring;
  assert.equal(preview.getState().filePath, 'B.md');
  assert.equal(preview.rendered, '# B');
});

test('switching files while the preview is being revealed preserves the latest selection', async () => {
  const { workspace, plugin, events, previews, addPreview } = await setup();
  const preview = addPreview();
  const leaf = previews[0];
  leaf.setViewState = ({ state }) => preview.setState(state, {});
  const revealing = deferred();
  const revealed = deferred();
  workspace.revealLeaf = () => {
    revealing.resolve();
    return revealed.promise;
  };
  const opening = plugin.openPreview(new MarkdownView('A.md', '# A'));
  await revealing.promise;
  workspace.activeView = new MarkdownView('B.md', '# B');
  events.get('file-open')(workspace.activeView.file);
  revealed.resolve();
  await opening;
  assert.equal(preview.getState().filePath, 'B.md');
  assert.equal(preview.rendered, '# B');
});

test('onOpen initializes Markmap with the active Obsidian color scheme', async () => {
  const { openPreview } = await setup();
  const darkPreview = await openPreview(createDocument(['theme-dark']));
  const lightPreview = await openPreview(createDocument());
  assert.equal(darkPreview.map.options?.colorScheme, 'dark');
  assert.equal(lightPreview.map.options?.colorScheme, 'light');
});

test('css-change updates colorScheme on every open preview when theme-dark toggles', async () => {
  const { events, openPreview } = await setup();
  const doc = createDocument();
  const previews = [await openPreview(doc), await openPreview(doc)];
  assert.equal(events.has('css-change'), true);

  doc.body.classList.add('theme-dark');
  events.get('css-change')();
  for (const preview of previews) {
    assert.deepEqual(
      preview.map.setOptionsCalls.map((call) => call.colorScheme),
      ['dark'],
    );
  }

  doc.body.classList.remove('theme-dark');
  events.get('css-change')();
  for (const preview of previews) {
    assert.deepEqual(
      preview.map.setOptionsCalls.map((call) => call.colorScheme),
      ['dark', 'light'],
    );
  }
});

test('css-change skips setOptions when the color scheme has not changed', async () => {
  const { events, openPreview } = await setup();
  const doc = createDocument(['theme-dark']);
  const preview = await openPreview(doc);

  doc.body.classList.add('custom-snippet-active');
  events.get('css-change')();
  assert.deepEqual(
    preview.map.setOptionsCalls.map((call) => call.colorScheme),
    [],
  );

  doc.body.classList.remove('theme-dark');
  events.get('css-change')();
  events.get('css-change')();
  assert.deepEqual(
    preview.map.setOptionsCalls.map((call) => call.colorScheme),
    ['light'],
  );
});
