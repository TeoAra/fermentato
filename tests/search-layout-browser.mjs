import assert from "node:assert/strict";
import { build } from "esbuild";
import puppeteer from "puppeteer";
import { execFileSync } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";

// Real search and image components. No authentication or live database writes.
const bundle = await build({
  stdin: { loader: "tsx", resolveDir: process.cwd(), contents: `
    import React from "react";
    import {createRoot} from "react-dom/client";
    import {HelmetProvider} from "react-helmet-async";
    import {QueryClient,QueryClientProvider} from "@tanstack/react-query";
    import Search from "./client/src/pages/search";
    import Image from "./client/src/components/image-with-fallback";
    const client=new QueryClient({defaultOptions:{queries:{retry:false,queryFn:async({queryKey})=>{
      const response=await fetch(queryKey.join("/"));if(!response.ok)throw Error("Request failed");return response.json();
    }}}});
    createRoot(document.getElementById("root")).render(
      <HelmetProvider><QueryClientProvider client={client}><Search/>
        <div id="legacy-image"><Image src="/ok.svg" alt="Legacy image" imageType="beer" className="h-20 w-20 object-contain"/></div>
      </QueryClientProvider></HelmetProvider>
    );
  `},
  bundle: true, write: false, jsx: "automatic", format: "iife",
  define: { "process.env.NODE_ENV": '"production"', "import.meta.env": "{}" },
});
const files=await readdir("dist/public/assets");
const css=(await Promise.all(files.filter(f=>f.endsWith(".css")).map(f=>readFile(`dist/public/assets/${f}`,"utf8")))).join("\n");
const browser=await puppeteer.launch({
  executablePath:process.env.PUPPETEER_EXECUTABLE_PATH||execFileSync("which",["chromium"],{encoding:"utf8"}).trim(),
  headless:true,args:["--no-sandbox"],
});
try {
  const page=await browser.newPage(), errors=[];
  const fixtures={
    beers:Array.from({length:6},(_,i)=>({id:i+1,name:`Luppolino ${i+1} dal nome particolarmente lungo`,breweryName:"Birrificio di prova",
      style:"Italian Pilsner",abv:4.9,ibu:25,imageUrl:[null,"/ok.svg","/broken.svg"][i%3]})),
    breweries:[{id:10,name:"Birrificio Luppolino",location:"Padova",country:"Italia",logoUrl:"/ok.svg"}],
    pubs:[{id:20,slug:"luppolino",name:"Luppolino Pub",city:"Albignasego",address:"Via Prova",logoUrl:"/broken.svg"}],
  };
  page.on("pageerror",error=>errors.push(error.message));
  await page.setRequestInterception(true);
  page.on("request",request=>{
    const url=new URL(request.url());
    if(request.isNavigationRequest())return request.respond({status:200,contentType:"text/html",body:
      '<html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0"><div id="root"></div></body></html>'});
    if(url.pathname==="/ok.svg")return request.respond({status:200,contentType:"image/svg+xml",body:
      '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="400"><rect width="240" height="400" fill="orange"/></svg>'});
    if(url.pathname==="/broken.svg")return request.respond({status:404,body:"Not found"});
    let data=[];
    if(url.pathname==="/api/search"){
      const type=url.searchParams.get("type")||"all";
      data=Object.fromEntries(Object.entries(fixtures).map(([key,items])=>[key,type==="all"||type===key?items:[]]));
    }else if(url.pathname==="/api/auth/user")data=null;
    return request.respond({status:200,contentType:"application/json",body:JSON.stringify(data)});
  });
  for(const width of [320,390,768,1280])for(const dark of [false,true]){
    await page.setViewport({width,height:844,isMobile:width<768,hasTouch:width<768});
    await page.goto("http://search-layout.test/search?q=Luppolino");
    await page.addStyleTag({content:css});
    if(dark)await page.evaluate(()=>document.documentElement.classList.add("dark"));
    await page.addScriptTag({content:bundle.outputFiles[0].text});
    await page.waitForSelector('a[href="/beer/1"]');
    await new Promise(resolve=>setTimeout(resolve,500));
    const cards=await page.$$eval('a[href^="/beer/"],a[href="/brewery/10"],a[href="/pub/luppolino"]',links=>links.map(link=>{
      const card=link.firstElementChild, image=card.firstElementChild, title=card.querySelector(".font-bold");
      const c=card.getBoundingClientRect(),i=image.getBoundingClientRect(),t=title.getBoundingClientRect();
      return {href:link.getAttribute("href"),width:i.width,height:i.height,titleWidth:t.width,
        imageInside:i.left>=c.left&&i.right<=c.right,titleInside:t.left>=i.right&&t.right<=c.right,cardWidth:c.width};
    }));
    assert.equal(cards.length,8);
    for(const card of cards){
      assert.equal(card.width,card.href.startsWith("/beer/")?58:68,JSON.stringify(card));
      assert.equal(card.height,64,JSON.stringify(card));
      assert.ok(card.imageInside&&card.titleInside&&card.titleWidth>30,JSON.stringify(card));
      assert.ok(card.cardWidth<=width,JSON.stringify(card));
    }
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),"No horizontal overflow");
    await page.waitForFunction(()=>document.querySelector('a[href="/beer/2"] img')?.naturalWidth>0);
    assert.equal(await page.$eval('a[href="/beer/2"]',link=>link.firstElementChild.firstElementChild.querySelector("div.absolute")),null,"Loaded image is not covered by a placeholder");
    for(const href of ["/beer/1","/beer/3"]){
      assert.ok(await page.$eval(`a[href="${href}"]`,link=>Boolean(link.firstElementChild.firstElementChild.querySelector("svg"))),"Missing/broken image keeps its fallback");
    }
    const legacy=await page.$eval("#legacy-image>div",n=>({width:n.getBoundingClientRect().width,height:n.getBoundingClientRect().height}));
    assert.deepEqual(legacy,{width:80,height:80},"Legacy className sizing preserved");
    for(const [label,href] of [["Birre",'/beer/1'],["Birrifici",'/brewery/10'],["Pub",'/pub/luppolino']]){
      await page.evaluate(label=>[...document.querySelectorAll("button")].find(b=>b.textContent.trim().startsWith(label)).click(),label);
      await page.waitForSelector(`a[href="${href}"]`);
    }
    console.log(`PASS ${width}px ${dark?"dark":"light"}: all result types, loaded/missing/broken images, legacy dimensions, tabs and no overflow`);
  }
  assert.deepEqual(errors,[]);
}finally{await browser.close()}
