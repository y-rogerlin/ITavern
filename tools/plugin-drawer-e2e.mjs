#!/usr/bin/env node
/** v3.2 real Edge: startup progress bar, bottom-sheet plugin center, separate installed/install panels. */
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import net from 'node:net';
import { spawn } from 'node:child_process'; import { fileURLToPath } from 'node:url'; import { chromium } from 'playwright-core';
const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const EDGE=[process.env.BROWSER_PATH,'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe','C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].filter(Boolean).find((p)=>fs.existsSync(p));
const sleep=(ms)=>new Promise(r=>setTimeout(r,ms)); const tempDir=fs.mkdtempSync(path.join(os.tmpdir(),'itavern-v32-drawer-')); let backend,browser,base='',log='';
const failures=[],pageErrors=[],consoleErrors=[];
async function step(name,fn){try{await fn();console.log('  ✓ '+name);}catch(err){failures.push(name+': '+err.message);console.log('  ✗ '+name+'\n    '+String(err.stack||err).split('\n').slice(0,6).join('\n    '));}}
async function waitUntil(fn,timeout=12000,interval=60,label='condition'){const end=Date.now()+timeout;let last;while(Date.now()<end){try{last=await fn();if(last)return last;}catch(e){last=e;}await sleep(interval);}throw new Error(`Timeout waiting for ${label}: ${last?.message||last}`);}
const freePort=()=>new Promise((res,rej)=>{const s=net.createServer();s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>res(p));});s.on('error',rej);});
async function api(pathname,opts={}){const r=await fetch(base+pathname,{...opts,headers:{'Content-Type':'application/json',...(opts.headers||{})}});if(!r.ok)throw new Error(pathname+' '+r.status+' '+await r.text());return r.json();}
async function main(){
 if(!EDGE)throw new Error('No Edge executable'); const port=await freePort(); base=`http://127.0.0.1:${port}`;
 backend=spawn(process.env.PYTHON||'python',['-m','backend.main','--host','127.0.0.1','--port',String(port),'--data-dir',path.join(tempDir,'data'),'--site-dir',path.join(ROOT,'dist')],{cwd:ROOT,env:{...process.env,LIN_TAVERN_AUTH_REQUIRED:'0',LIN_TAVERN_CHAT_MEDIA_WORKER:'0',LIN_TAVERN_STAGE_MAINTENANCE:'0',PYTHONIOENCODING:'utf-8'},stdio:['ignore','pipe','pipe']});
 backend.stdout.on('data',d=>{log+=d});backend.stderr.on('data',d=>{log+=d});
 await waitUntil(async()=>{try{return (await fetch(base+'/api/health')).ok}catch{return false}},16000,100,'backend health');
 // Seed a genuinely installed, signed official plugin so the default installed panel has content.
 const installed=await api('/api/plugins/install',{method:'POST',body:JSON.stringify({id:'stage'})}); assert.equal(installed.plugin.id,'stage');
 browser=await chromium.launch({headless:true,executablePath:EDGE,args:['--disable-background-networking']}); const context=await browser.newContext({viewport:{width:1440,height:900}}); const page=await context.newPage(); page.setDefaultTimeout(12000);
 page.on('pageerror',e=>pageErrors.push(String(e)));page.on('console',m=>{if(m.type()==='error')consoleErrors.push(m.text());});
 let delayed=false; await page.route('**/api/bootstrap',async(route)=>{if(!delayed){delayed=true;await sleep(700);}await route.continue();});
 const shots=path.join(ROOT,'screenshots');fs.mkdirSync(shots,{recursive:true});
 await step('真实首屏载入显示确定进度条：后端 bootstrap 延迟期间显示阶段、进度值和已填充轨道，完成后卸载',async()=>{
  await page.goto(base,{waitUntil:'domcontentloaded'}); const loading=page.locator('[data-testid="app-loading"]'); await loading.waitFor({state:'visible',timeout:5000});
  const first=await loading.evaluate(el=>{const bar=el.querySelector('[role=progressbar]'),fill=bar?.querySelector('i');return {value:Number(bar?.getAttribute('aria-valuenow')),width:fill?.getBoundingClientRect().width||0,rail:bar?.getBoundingClientRect().width||0,text:el.textContent||''};});
  assert.ok(first.value>0&&first.value<100,'progress starts determinate while loading: '+JSON.stringify(first));assert.ok(first.width>0&&first.width<first.rail,`bar fill shown inside rail: ${first.width}/${first.rail}`);assert.ok(first.text.includes('正在载入工作台')&&/连接本地服务|读取数据库|解析回复/.test(first.text));assert.ok(!first.text.includes('NaN'));
  await page.screenshot({path:path.join(shots,'v3.2-loading-progress.png')});
  await page.waitForFunction(()=>window.__itavern?.app?.loaded===true,null,{timeout:16000});await loading.waitFor({state:'detached'});assert.equal(await page.evaluate(()=>window.__itavern.app.loadProgress),100);
 });
 await step('点击顶栏「插件」打开真正的底部抽屉：贴底、圆角、居中限宽、遮罩背景模糊；默认因已有插件显示「已安装」',async()=>{
  await page.evaluate(()=>{window.__itavern.chat.fullscreen=false}); await page.locator('.ws-tab[data-id="plugins"]').waitFor({state:'visible'}); await page.locator('.ws-tab[data-id="plugins"]').click();await page.waitForFunction(()=>window.__itavern.app.view==='plugins');const layer=page.locator('.v-pl-drawer-layer');const drawer=page.locator('.v-plugin-bottom-drawer');await drawer.waitFor({state:'visible'});await sleep(350);
  const geo=await drawer.evaluate(el=>{const r=el.getBoundingClientRect(),s=getComputedStyle(el);return {top:r.top,bottom:r.bottom,left:r.left,right:r.right,w:r.width,h:r.height,vw:innerWidth,vh:innerHeight,radius:s.borderTopLeftRadius,bottomRadius:s.borderBottomLeftRadius,bg:s.backgroundColor};});
  assert.equal(Math.round(geo.bottom),geo.vh,'drawer is anchored to viewport bottom');assert.ok(geo.top>=60&&geo.h>=500&&geo.h<geo.vh,'drawer is partial-height bottom sheet, not full page');assert.ok(geo.w>=900&&geo.w<=1200);assert.ok(Math.abs(geo.left-(geo.vw-geo.right))<2,'drawer horizontally centered');assert.equal(geo.radius,'18px');assert.equal(geo.bottomRadius,'0px');assert.equal(geo.bg,'rgb(21, 20, 19)');
  const scrim=await layer.locator('.v-pl-drawer-scrim').evaluate(el=>{const s=getComputedStyle(el);return {blur:s.backdropFilter||s.webkitBackdropFilter,bg:s.backgroundColor};});assert.ok(scrim.blur.includes('blur'));assert.ok(scrim.bg.includes('0.66'));
  await page.waitForFunction(()=>window.__itavern.plugins.loaded&&window.__itavern.plugins.items.length===1&&window.__itavern.plugins.stLoaded===true);
  assert.equal(await page.locator('[data-plugin-panel="installed"]').getAttribute('aria-selected'),'true');assert.equal(await page.locator('[data-testid="plugin-panel-installed"]').getAttribute('aria-selected'),'true');const headText=await drawer.locator('.v-pl-drawer-head').innerText();assert.ok(headText.includes('1 个已安装')&&headText.includes('1 个官方可选')&&!headText.includes('headerSummary')&&!headText.includes('plugins.loading'),'real header counter and refresh label rendered: '+headText);assert.equal((await page.locator('[data-testid="plugin-panel-installed"] em').innerText()).trim(),'1');assert.ok(!(await drawer.innerText()).includes('installedCount'),'no raw template expressions in drawer');
  await page.screenshot({path:path.join(shots,'v3.2-plugin-drawer-installed.png')});
 });
 await step('「已安装」只展示管理：原生 stage 卡片、ST 已安装空态、启停/卸载；没有安装表单、官方可安装包或本地导入',async()=>{
  const installed=page.locator('.v-pl-installed[data-plugin-id="stage"]');await installed.waitFor({state:'visible'});assert.equal(await installed.locator('[data-action="plugin-toggle"]').count(),1);assert.ok((await installed.innerText()).includes('已启用')&&(await installed.innerText()).includes('v2.0.1'));
  assert.equal(await page.locator('[data-testid="st-installed-empty"]').isVisible(),true);assert.equal(await page.locator('[data-action="st-install-link"]').count(),0);assert.equal(await page.locator('[data-action="plugin-install"]').count(),0);assert.equal(await page.locator('[data-action="plugin-import"]').count(),0);assert.equal(await page.locator('[data-plugin-file]').count(),0);assert.equal(await page.locator('[data-st-url]').count(),0);
 });
 await step('切到「安装插件」：只展示 ST GitHub 安装表单、官方可选插件、下载与本地 ZIP 导入；不再混入已安装管理卡片',async()=>{
  await page.locator('[data-testid="plugin-panel-install"]').click();await page.locator('[data-st-url]').waitFor({state:'visible'});assert.equal(await page.locator('[data-testid="plugin-panel-install"]').getAttribute('aria-selected'),'true');
  assert.equal(await page.locator('[data-plugin-panel="installed"]').getAttribute('aria-selected'),'false');assert.equal(await page.locator('.v-pl-installed').count(),0);assert.equal(await page.locator('.v-st-card').count(),0);assert.equal(await page.locator('[data-testid="st-installed-empty"]').count(),0);
  const pkg=page.locator('.v-pl-available[data-package-id="stage"]');await pkg.waitFor({state:'visible'});assert.equal(await pkg.locator('[data-action="plugin-install"]').count(),1);assert.ok((await pkg.innerText()).includes('已安装'));assert.equal(await page.locator('[data-action="plugin-install-download"]').count(),1);assert.equal(await page.locator('[data-action="plugin-import"]').count(),1);assert.equal(await page.locator('[data-testid="plugin-install-panel"]').isVisible(),true);
  await page.screenshot({path:path.join(shots,'v3.2-plugin-drawer-install.png')});
 });
 await step('抽屉内同步显示真实加载条；Esc、关闭按钮、遮罩三种方式均返回原工作区，插件与数据未被改动',async()=>{
  let delayedPlugins=false;await page.route('**/api/plugins',async(route)=>{if(!delayedPlugins){delayedPlugins=true;await sleep(500);}await route.continue();});
  await page.locator('[data-action="plugin-refresh"]').click();await page.locator('.v-pl-syncbar').waitFor({state:'visible'});assert.equal(await page.locator('.v-pl-syncbar').getAttribute('role'),'progressbar');await page.locator('.v-pl-syncbar').waitFor({state:'hidden',timeout:6000});
  await page.keyboard.press('Escape');await page.waitForFunction(()=>window.__itavern.app.view==='chat');assert.equal(await page.locator('.v-pl-drawer-layer').count(),0);assert.equal(await page.locator('.ws-tab[data-id="stage"]').count(),1,'installed stage remains enabled');
  await page.locator('.ws-tab[data-id="plugins"]').click();await page.locator('.v-plugin-bottom-drawer').waitFor({state:'visible'});await page.locator('[data-action="plugin-drawer-close"]').click();await page.waitForFunction(()=>window.__itavern.app.view==='chat');
  await page.locator('.ws-tab[data-id="plugins"]').click();await page.locator('.v-plugin-bottom-drawer').waitFor({state:'visible'});await page.locator('.v-pl-drawer-scrim').click({position:{x:25,y:25}});await page.waitForFunction(()=>window.__itavern.app.view==='chat');
  const state=await page.evaluate(async()=>await(await fetch('/api/plugins')).json());assert.equal(state.items.find(x=>x.id==='stage').enabled,true);assert.equal(pageErrors.length,0,pageErrors.join('\n'));assert.equal(consoleErrors.filter(e=>!e.includes('favicon')).length,0,consoleErrors.join('\n'));
 });
}
try{await main();}catch(err){failures.push('fatal: '+(err?.stack||err));console.error(err);}finally{try{await browser?.close()}catch{}try{backend?.kill()}catch{}await sleep(250);try{fs.rmSync(tempDir,{recursive:true,force:true})}catch{}}
console.log(`\n--- ITavern v3.2 loading + plugin drawer E2E: ${failures.length?'FAILED':'5/5 passed'} ---`);if(failures.length){console.log(failures.join('\n'));console.log('PAGE',pageErrors,'CONSOLE',consoleErrors);console.log(log.slice(-1800));process.exit(1);}
