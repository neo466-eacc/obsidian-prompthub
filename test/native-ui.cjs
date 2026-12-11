/**
 * Native Obsidian UI regression driver. Install alongside PromptHub only in a
 * disposable vault at <os.tmpdir()>/prompthub-ui-<id>/vault, with every Agent
 * source and automatic sync disabled. This driver opens a synthetic note,
 * exercises real menus and hover DOM events, writes ../results.json, then
 * quits that isolated Obsidian instance. Never install in a personal vault.
 * Pure Node coverage for these interactions lives in test/view.ts.
 */
const {Plugin, MarkdownView, Menu}=require('obsidian');
const fs=require('node:fs');const path=require('node:path');const os=require('node:os');
module.exports=class extends Plugin {
 onload(){this.app.workspace.onLayoutReady(()=>void this.run());}
 async run(){
 const root=path.dirname(this.app.vault.adapter.getBasePath());
 if(fs.realpathSync(path.dirname(root))!==fs.realpathSync(os.tmpdir())||!path.basename(root).startsWith('prompthub-ui-'))return;
 const checks=[];const errors=[];const pause=ms=>new Promise(r=>window.setTimeout(r,ms));
 const check=(condition,name)=>{checks.push({name,passed:!!condition});};
 try{
 const p=this.app.plugins.getPlugin('prompthub');
 if(!p||['enableCodex','enableClaudeCode','enableAntigravity','enableCursor','enableWorkbuddy','enableOpencode','syncOnStartup','liveSync'].some(k=>p.settings[k]))throw Error('Real sources must be disabled');
 const file=this.app.vault.getAbstractFileByPath('UI fixture.md') || await this.app.vault.create('UI fixture.md','# First\n\n## Second\n\nSynthetic content only.');
 const leaf=this.app.workspace.getLeaf(false); await leaf.openFile(file);
 this.app.workspace.setActiveLeaf(leaf,{focus:true}); await pause(150);
 const note=this.app.workspace.getActiveViewOfType(MarkdownView);p.rail.refresh();
 let trigger=document.querySelector('.ph-outline-trigger');
 check(!!trigger&&!trigger.classList.contains('is-hidden'),'outline trigger visible on ordinary note');
 trigger.dispatchEvent(new MouseEvent('mouseenter'));await pause(250);
 check(p.rail.isOpen&&getComputedStyle(document.querySelector('.ph-outline-panel')).opacity==='1','hover opens visible outline while note active');
 p.rail.close();
 await p.activateView(); await pause(100);
 const view=this.app.workspace.getLeavesOfType('prompthub-view')[0].view;
 this.app.workspace.setActiveLeaf(view.leaf,{focus:true}); await pause(100);
 check(this.app.workspace.getActiveViewOfType(MarkdownView)===null,'sidebar actually owns focus');
 const button=view.contentEl.querySelector('.ph-chip--select');
 button.dispatchEvent(new MouseEvent('click',{bubbles:true,clientX:button.getBoundingClientRect().left,clientY:button.getBoundingClientRect().bottom,view:window}));
 await pause(1200);check(!!document.querySelector('.menu'),'platform menu remains open beyond 500ms');
 const codex=[...document.querySelectorAll('.menu-item')].find(el=>el.textContent.includes('Codex'));if(codex)codex.click();await pause(150);
 check(view.platform==='codex'&&!document.querySelector('.menu'),'selecting Codex filters and closes menu');
 p.rail.refresh();trigger=document.querySelector('.ph-outline-trigger');
 check(trigger&&!trigger.classList.contains('is-hidden'),'outline trigger survives sidebar focus');
 trigger.dispatchEvent(new MouseEvent('mouseenter'));await pause(250);
 check(p.rail.isOpen&&document.querySelectorAll('.ph-outline-item').length===2,'hover opens headings with sidebar focused');
 const panel=document.querySelector('.ph-outline-panel');
 trigger.dispatchEvent(new MouseEvent('mouseleave'));panel.dispatchEvent(new MouseEvent('mouseenter'));await pause(400);
 check(p.rail.isOpen,'pointer can travel into outline without collapse');
 panel.dispatchEvent(new MouseEvent('mouseleave'));trigger.dispatchEvent(new MouseEvent('mouseenter'));await pause(400);
 check(p.rail.isOpen,'returning to rail cancels close');
 trigger.dispatchEvent(new MouseEvent('mouseleave'));await pause(400);check(!p.rail.isOpen,'leaving outline closes after grace period');
 await this.app.plugins.disablePlugin('prompthub');await p.whenUnloaded();
 check(!document.querySelector('.ph-outline-trigger')&&!document.querySelector('.ph-outline-panel')&&!document.querySelector('.menu'),'unload removes menus and outline');
 }catch(e){errors.push(e.stack||String(e));}
 fs.writeFileSync(path.join(root,'results.json'),JSON.stringify({title:document.title,checks,errors},null,2));
 window.setTimeout(()=>require('electron').remote.app.quit(),100);
 }
};
