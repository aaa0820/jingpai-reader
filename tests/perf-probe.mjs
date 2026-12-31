#!/usr/bin/env node
// 翻页性能探针：节流4x CPU，连翻6页，量克隆就绪/长任务/帧耗时。用法 SAMPLE=.. FONT=.. node tests/perf-probe.mjs
import puppeteer from '../../cloud-library/node_modules/puppeteer-core/lib/esm/puppeteer/puppeteer-core.js';
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
const SAMPLE=process.env.SAMPLE,FONT=process.env.FONT,PORT=8797,BASE=`http://127.0.0.1:${PORT}`;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const server=spawn('node',['server.mjs'],{cwd:new URL('..',import.meta.url).pathname,env:{...process.env,PORT:String(PORT),SAMPLE,FONT},stdio:'ignore'});
await sleep(700);
const exe=process.env.CHROME||`${homedir()}/.cache/ms-playwright/chromium_headless_shell-1260/chrome-headless-shell-linux64/chrome-headless-shell`;
const browser=await puppeteer.launch({executablePath:exe,args:['--no-sandbox']});
const page=await browser.newPage();
await page.setViewport({width:390,height:844,deviceScaleFactor:2,isMobile:true,hasTouch:true});
const cdp=await page.createCDPSession();
await cdp.send('Emulation.setCPUThrottlingRate',{rate:4});
await page.goto(BASE+'/?open=private',{waitUntil:'domcontentloaded'});
await page.evaluate(()=>{localStorage.removeItem('jingpaiProgress');localStorage.setItem('jingpaiSettings',JSON.stringify({mode:'paginated',pageAnim:'simulation',original:true,font:'custom',bg:'#ececea',margin:22,fs:23,lhPx:36,ls:0.02,pm:5,fontUrl:'/private/font.ttf',defaultFontUrl:'vendor/noto-sans-sc-350-subset.woff2'}));});
await page.reload({waitUntil:'domcontentloaded'});
await page.waitForFunction(()=>window.__jingpai?.reader&&window.__jingpai?.loc,{timeout:60000});
await sleep(1500);
const tocIdx=await page.evaluate(()=>window.__jingpai.reader.toc.findIndex(t=>/第\s*2\s*章/.test(t.label)));
await page.evaluate(i=>window.__jingpai.reader.gotoToc(i),tocIdx);
await sleep(2500);
await page.evaluate(()=>{
  window.__perf={long:[],frames:[],last:performance.now()};
  new PerformanceObserver(l=>{for(const e of l.getEntries())window.__perf.long.push(Math.round(e.duration))}).observe({entryTypes:['longtask']});
  const loop=t=>{window.__perf.frames.push(t-window.__perf.last);window.__perf.last=t;requestAnimationFrame(loop)};
  requestAnimationFrame(loop);
});
const readyWait=async()=>{const t0=Date.now();while(Date.now()-t0<8000){const r=await page.evaluate(()=>window.__jingpai.reader.animationState.readyNext);if(r)return Date.now()-t0;await sleep(50)}return -1};
console.log('initial readyNext ms',await readyWait());
const turns=[];
for(let k=0;k<6;k++){
  const t0=Date.now();
  await page.evaluate(()=>window.__jingpai.reader.turnAnimated(1));
  const turnMs=Date.now()-t0;
  const readyMs=await readyWait();
  const loc=await page.evaluate(()=>({page:window.__jingpai.loc.page,pageCount:window.__jingpai.loc.pageCount}));
  turns.push({turnMs,readyMs,...loc});
  console.log('turn',k,turns[k]);
}
// 快速连翻：不等预建，间隔350ms点翻
const fast=[];
for(let k=0;k<4;k++){const t0=Date.now();await page.evaluate(()=>window.__jingpai.reader.turnAnimated(1));fast.push(Date.now()-t0);await sleep(120)}
console.log('fast turns ms',fast);
await sleep(1000);
const perf=await page.evaluate(()=>window.__perf);
const frames=perf.frames.filter(f=>f>0&&f<1000).sort((a,b)=>a-b);
const p90=frames[Math.floor(frames.length*0.9)]||0;
console.log(JSON.stringify({longTasks:perf.long,longCount:perf.long.length,longMax:Math.max(0,...perf.long),
  frameP90:Math.round(p90*10)/10,frameMax:Math.round(Math.max(0,...frames)),jank32:frames.filter(f=>f>32).length,frames:frames.length}));
await browser.close();server.kill();
