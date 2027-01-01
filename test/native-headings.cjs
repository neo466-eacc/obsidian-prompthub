/** Run only as a driver plugin in a disposable prompthub-ui-* vault. */
const { Plugin, MarkdownView } = require('obsidian');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

module.exports = class extends Plugin {
 onload() { this.app.workspace.onLayoutReady(() => void this.run()); }
 async run() {
  const root = path.dirname(this.app.vault.adapter.getBasePath());
  if (fs.realpathSync(path.dirname(root)) !== fs.realpathSync(os.tmpdir()) || !path.basename(root).startsWith('prompthub-ui-')) return;
  const checks = [], errors = [], observations = [];
  const pause = ms => new Promise(resolve => window.setTimeout(resolve, ms));
  const check = (ok, name) => checks.push({ name, passed: !!ok });
  const wait = async predicate => { for (let i = 0; i < 100; i++) { if (predicate()) return; await pause(50); } throw Error('UI condition timed out'); };
  try {
   const plugin = this.app.plugins.getPlugin('prompthub');
   if (!plugin || ['enableCodex', 'enableClaudeCode', 'enableAntigravity', 'enableCursor', 'enableWorkbuddy', 'enableOpencode', 'syncOnStartup', 'liveSync'].some(key => plugin.settings[key])) throw Error('Real sources must be disabled');
   const title = '1. 请检查 Chinese 与 English 混排的标题，确保 width changes 自动适应 😀 without losing any text. '.repeat(4).trim();
   const content = `---\nprompthub: true\ncssclasses: [prompthub-note]\n---\n\n## ${title}\n\n*2027-01-01 15:00*\n\n\`\`\`text\n${title}\n## literal body heading\n\`\`\`\n\n## 2. 简短标题\n\nEnd.\n`;
   const file = await this.app.vault.create('Generated.md', content);
   const ordinary = await this.app.vault.create('Ordinary.md', `## ${title}\n\nOrdinary note.\n`);
   const leaf = this.app.workspace.getLeaf(false); await leaf.openFile(file);
   const view = leaf.view;
   if (!(view instanceof MarkdownView)) throw Error('No Markdown view');
   await view.setState({ file: file.path, mode: 'preview' }, {});
   await wait(() => view.containerEl.querySelector('.markdown-preview-view.prompthub-note h2'));
   const heading = view.containerEl.querySelector('.markdown-preview-view h2');
   const measure = (element, name) => { const css = getComputedStyle(element); const value = { name, width: element.clientWidth, scroll: element.scrollWidth, height: element.getBoundingClientRect().height, lineHeight: css.lineHeight, paddingTop:css.paddingTop, paddingBottom:css.paddingBottom, whiteSpace: css.whiteSpace, overflow: css.overflow, ellipsis: css.textOverflow }; observations.push(value); return value; };
   const sizer = view.containerEl.querySelector('.markdown-preview-sizer');
   for (const width of [280, 640]) {
    sizer.style.width = `${width}px`; sizer.style.maxWidth = `${width}px`; await pause(100);
    const m = measure(heading, `reading-${width}`);
    check(m.whiteSpace === 'nowrap' && m.ellipsis === 'ellipsis' && m.scroll > m.width && m.height <= parseFloat(m.lineHeight) + 2, `reading heading is one clipped line at ${width}px`);
   }
   check(observations[1].width > observations[0].width, 'reading heading uses more space as pane grows');
   heading.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
   check(heading.title === title && heading.textContent === title, 'reading hover exposes full title without rewriting visible text');
   const code = [...view.containerEl.querySelectorAll('.markdown-preview-view pre code')].find(element => element.textContent.includes('## literal body heading'));
   check(code && code.textContent.includes(title) && code.textContent.includes('## literal body heading') && getComputedStyle(code).textOverflow !== 'ellipsis', 'code block retains full original text');
   check(getComputedStyle(view.containerEl.querySelectorAll('.markdown-preview-view h2')[1]).whiteSpace === 'nowrap', 'short heading uses same responsive rule');
   const image = await require('electron').remote.getCurrentWebContents().capturePage();
   fs.writeFileSync(path.join(root, 'reading.png'), image.toPNG());

   await view.setState({ file: file.path, mode: 'source', source: false }, {});
   view.editor.setCursor({ line: 7, ch: 0 });
   await wait(() => view.containerEl.querySelector('.markdown-source-view.is-live-preview.prompthub-note .cm-line.HyperMD-header-2:not(.cm-active)'));
   const editorSizer = view.containerEl.querySelector('.cm-sizer');
   for (const width of [280, 640]) {
    editorSizer.style.width = `${width}px`; editorSizer.style.maxWidth = `${width}px`; await pause(150);
    const line = view.containerEl.querySelector('.cm-line.HyperMD-header-2:not(.cm-active)');
    const m = measure(line, `live-${width}`);
    check(['nowrap', 'pre'].includes(m.whiteSpace) && m.ellipsis === 'ellipsis' && m.scroll > m.width && m.height - parseFloat(m.paddingTop) - parseFloat(m.paddingBottom) <= parseFloat(m.lineHeight) + 2, `live-preview heading is one clipped line at ${width}px`);
    line.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    check(line.title === title, `live-preview hover exposes complete title at ${width}px`);
   }
   check(observations[3].width > observations[2].width, 'live-preview heading uses more space as pane grows');
   const liveImage = await require('electron').remote.getCurrentWebContents().capturePage();
   fs.writeFileSync(path.join(root, 'live-preview.png'), liveImage.toPNG());
   view.editor.setCursor({ line: 5, ch: 4 }); await pause(150);
   const active = view.containerEl.querySelector('.cm-line.HyperMD-header-2.cm-active');
   check(active && getComputedStyle(active).whiteSpace !== 'nowrap', 'active heading wraps so all text remains editable');
   await view.setState({ file: file.path, mode: 'source', source: true }, {}); await pause(150);
   check(!view.containerEl.querySelector('.is-live-preview'), 'source mode is not live preview');
   check([...view.containerEl.querySelectorAll('.cm-line.HyperMD-header-2')].every(line => getComputedStyle(line).whiteSpace !== 'nowrap'), 'source-mode heading keeps native wrapping');
   check(await this.app.vault.read(file) === content, 'display and mode changes never modify Markdown');

   await leaf.openFile(ordinary); await view.setState({ file: ordinary.path, mode: 'preview' }, {});
   await wait(() => view.containerEl.querySelector('.markdown-preview-view h2'));
   const ordinaryHeading = view.containerEl.querySelector('.markdown-preview-view h2');
   check(getComputedStyle(ordinaryHeading).whiteSpace !== 'nowrap', 'ordinary note keeps native heading wrapping');
   ordinaryHeading.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
   check(!ordinaryHeading.title, 'ordinary note does not acquire a tooltip');

   await leaf.openFile(file); await view.setState({ file: file.path, mode: 'preview' }, {});
   await wait(() => view.containerEl.querySelector('.prompthub-note h2'));
   await this.app.plugins.disablePlugin('prompthub'); await plugin.whenUnloaded();
   const after = view.containerEl.querySelector('.prompthub-note h2'); after.removeAttribute('title');
   after.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
   check(!after.title, 'plugin unload removes the document listener');
  } catch (error) { errors.push(error.stack || String(error)); }
  fs.writeFileSync(path.join(root, 'results.json'), JSON.stringify({ checks, errors, observations }, null, 2));
  window.setTimeout(() => require('electron').remote.app.quit(), 100);
 }
};
