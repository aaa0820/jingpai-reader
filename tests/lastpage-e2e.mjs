#!/usr/bin/env node
// 每章最后一页右边缘切字回归：多章末页量段落 rect，行尾应在屏内留边距。
// 用法：SAMPLE=/path/book.epub FONT=/path/font.ttf node tests/lastpage-e2e.mjs
import puppeteer from '../../cloud-library/node_modules/puppeteer-core/lib/esm/puppeteer/puppeteer-core.js';
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
const SAMPLE=process.env.SAMPLE,FONT=process.env.FONT;
if(!SAMPLE||!FONT){console.error('需要 SAMPLE 和 FONT');process.exit(2)}
const PORT=8798,BASE=`http://127.0.0.1:${PORT}`;
mkdirSync(new URL('./screenshots',import.meta.url),{recursive:true});
const shot=n=>new URL(`./screenshots/${n}.png`,import.meta.url).pathname;
let pass=0,fail=0;const ok=(c,n,x='')=>{c?pass++:fail++;console.log(`${c?'✓':'✗'} ${n} ${x}`)};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const server=spawn('node',['server.mjs'],{cwd:new URL('..',import.meta.url).pathname,env:{...process.env,PORT:String(PORT),SAMPLE,FONT},stdio:'ignore'});
await sleep(700);
const exe=process.env.CHROME||`${homedir()}/.cache/ms-playwright/chromium_headless_shell-1260/chrome-headless-shell-linux64/chrome-headless-shell`;
const browser=await puppeteer.launch({executablePath:exe,args:['--no-sandbox']});
const page=await browser.newPage();
await page.setViewport({width:390,height:844,deviceScaleFactor:2,isMobile:true,hasTouch:true});
const errors=[];page.on('pageerror',e=>errors.push(e.message));
await page.goto(BASE+'/?open=private',{waitUntil:'domcontentloaded'});
await page.evaluate(()=>{localStorage.removeItem('jingpaiProgress');localStorage.setItem('jingpaiSettings',JSON.stringify({mode:'paginated',pageAnim:'simulation',original:true,font:'custom',bg:'#ececea',margin:22,fs:23,lhPx:36,ls:0.02,pm:5,fontUrl:'/private/font.ttf',defaultFontUrl:'vendor/noto-sans-sc-350-subset.woff2'}));});
await page.reload({waitUntil:'domcontentloaded'});
await page.waitForFunction(()=>window.__jingpai?.reader&&window.__jingpai?.loc,{timeout:60000});
await sleep(1500);
const chapters=await page.evaluate(()=>window.__jingpai.reader.toc.map((t,i)=>({i,label:t.label})).filter(t=>/第\s*\d+\s*章/.test(t.label)).slice(0,4));
for(const ch of chapters){
  await page.evaluate(i=>window.__jingpai.reader.gotoToc(i),ch.i);
  await sleep(2000);
  // 直接跳末页（within=1）
  await page.evaluate(async()=>{const r=window.__jingpai.reader;await r.gotoSection(r.sectionIndex,1)});
  await sleep(1200);
  const m=await page.evaluate(()=>{
    const f=document.querySelector('#rBody iframe.epub-frame'),d=f.contentDocument,de=d.documentElement;
    const rects=[...d.querySelectorAll('p')].flatMap(p=>[...p.getClientRects()])
      .filter(r=>r.width>200&&r.left>-10&&r.left<390);
    return{loc:{page:window.__jingpai.loc.page,pageCount:window.__jingpai.loc.pageCount},
      scrollW:de.scrollWidth,scrollLeft:de.scrollLeft,
      lefts:rects.map(r=>Math.round(r.left)),rights:rects.map(r=>Math.round(r.right))};
  });
  console.log(ch.label,JSON.stringify(m));
  ok(m.loc.page===m.loc.pageCount-1,`${ch.label} 到达末页`,`${m.loc.page+1}/${m.loc.pageCount}`);
  ok(m.rights.length>0&&Math.max(...m.rights)<=370,`${ch.label} 末页行尾不切（右≤370）`,`rights=${m.rights}`);
  ok(m.lefts.length>0&&Math.min(...m.lefts)>=15,`${ch.label} 末页左缘正常`,`lefts=${m.lefts}`);
  await page.screenshot({path:shot(`29-lastpage-ch${ch.i}`)});
  // 卷页到下一章再回来，克隆层末页也不切
  await page.evaluate(()=>window.__jingpai.reader.turnAnimated(1));
  await sleep(900);
  await page.evaluate(()=>window.__jingpai.reader.turnAnimated(-1));
  await sleep(900);
  const back=await page.evaluate(()=>({page:window.__jingpai.loc.page,pageCount:window.__jingpai.loc.pageCount,section:window.__jingpai.loc.section}));
  ok(back.page===back.pageCount-1,`${ch.label} 跨章卷回仍在末页`,JSON.stringify(back));
}
ok(errors.length===0,'无 JS 错误',errors.join(';'));
console.log(`\n${pass}/${pass+fail} 通过`);
await browser.close();server.kill();
process.exit(fail?1:0);
