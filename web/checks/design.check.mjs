// Optional browser regression check; use an existing Playwright installation.
// node --import tsx web/checks/design.check.mjs (PLAYWRIGHT_MODULE / CHROMIUM_PATH may point to bundled runtimes).
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { renderBrandedHtml } from "../../server/src/branding.ts";
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..", process.env.DESIGN_ROOT || "web/public");
const brand = 'Family <Cloud> & "Photos"';
const usage = {usedBytes:123456,quotaBytes:1024**3};
const days = Array.from({length:90},(_,i)=>({day:new Date(Date.UTC(2026,9,26-i*31)).toISOString().slice(0,10),count:20}));
const media = days.flatMap(({day,count},d)=>Array.from({length:count},(_,n)=>({id:`m-${d}-${String(99-n)}`,originalName:`Photo-${d}-${n}.svg`,takenAt:`${day}T12:00:00Z`,uploadedAt:`${day}T12:00:00Z`,mediaType:n===19?'video':'photo',favorite:n===0,thumbUrl:'/test.svg',fileUrl:'/test.svg',sizeBytes:100,width:640,height:480})));
let calls=[];
const drive=[{id:'folder',isFolder:true,originalName:'Documents',uploadedAt:'2026-10-26T12:00:00Z'},...['text','pdf','image','zip'].map(kind=>({id:kind,originalName:`${kind}.${({text:'txt',image:'png'})[kind]||kind}`,mimeType:({text:'text/plain',pdf:'application/pdf',image:'image/svg+xml',zip:'application/zip'})[kind],fileUrl:`/fixture/${kind}`,sizeBytes:150,uploadedAt:'2026-10-26T12:00:00Z'}))];
const svg='<svg xmlns="http://www.w3.org/2000/svg" width="640" height="480"><rect width="640" height="480" fill="#24664f"/></svg>';
function pdf() {
  const objects=['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [3 0 R] /Count 1 >>','<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Contents 4 0 R >>','<< /Length 0 >>\nstream\n\nendstream'];
  let value='%PDF-1.4\n';const offsets=[0];objects.forEach((o,i)=>{offsets.push(Buffer.byteLength(value));value+=`${i+1} 0 obj\n${o}\nendobj\n`;});const start=Buffer.byteLength(value);
  value+=`xref\n0 5\n0000000000 65535 f \n`+offsets.slice(1).map(n=>`${String(n).padStart(10,'0')} 00000 n \n`).join('')+`trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`;return value;
}
const types={'.js':'text/javascript','.css':'text/css','.html':'text/html','.png':'image/png','.svg':'image/svg+xml','.webmanifest':'application/manifest+json'};
const server=createServer(async(req,res)=>{
  const url=new URL(req.url,'http://localhost'); const p=url.pathname;
  const send=(body,type='application/json',status=200)=>{res.writeHead(status,{'Content-Type':type,'Cache-Control':'no-store'});res.end(type==='application/json'?JSON.stringify(body):body);};
  if(p.startsWith('/api/')) {
    calls.push([req.method,p]);
    if(p==='/api/device-requests/status')return send({status:'approved'});
    if(p==='/api/auth/login')return send({token:'fixture-only',user:{username:'Fixture'},usage});
    if(p==='/api/auth/logout')return send({ok:true});
    if(p==='/api/me')return send({user:{username:'Fixture'},usage});
    if(p==='/api/media/timeline')return send({days});
    if(p==='/api/media') {
      const before=url.searchParams.get('before');
      const date=before?.split('~')[0];
      return send({items:media.filter(m=>!date||m.takenAt<date).slice(0,Number(url.searchParams.get('limit')||120)),usage,nextCursor:null});
    }
    if(p==='/api/people/unnamed')return send({person:null});
    if(p==='/api/media/search')return send({items:media.slice(0,2)});
    if(p==='/api/drive')return send({items:url.searchParams.has('parentId')?[]:drive,path:[],usage});
    if(p==='/api/drive/uploads')return send({uploads:[]});
    if(p==='/api/albums')return send({albums:[{id:'fixture-album',name:'<script>Fixture album</script>',itemCount:2,contributorCount:1,pendingCount:1,sharePath:'/a#fixture',joinOpen:true}]});
    if(p==='/api/albums/fixture-album')return send({album:{id:'fixture-album',name:'<script>Fixture album</script>',joinOpen:true,sharePath:'/a#fixture'},contributors:[{id:'member',name:'Fixture',status:'pending'}],items:media.slice(0,2)});
    if(p.startsWith('/api/albums/fixture-album/items/')&&p.endsWith('/thumb'))return send(svg,'image/svg+xml');
    if(p==='/api/temporary-shares')return send({shares:[]});
    return send({error:'Unhandled fixture request'},'application/json',404);
  }
  if(p==='/test.svg'||p==='/fixture/image')return send(svg,'image/svg+xml');
  if(p==='/fixture/text')return send('<script>window.__previewXss=true</script>\nA safe text preview.','text/plain');
  if(p==='/fixture/pdf')return send(pdf(),'application/pdf');
  if(p==='/fixture/zip')return send('PK fixture','application/zip');
  const file=path.resolve(root,'.'+(p==='/'?'/index.html':p));
  if(!file.startsWith(root+path.sep))return send('Forbidden','text/plain',403);
  try {const content=await readFile(file);return send(p==='/'||p.endsWith('.html')?renderBrandedHtml(content.toString(),brand):content,types[path.extname(file)]||'application/octet-stream');} catch {return send('Not found','text/plain',404);}
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const origin=`http://127.0.0.1:${server.address().port}`;
const browser=await chromium.launch({headless:true,...(process.env.CHROMIUM_PATH?{executablePath:process.env.CHROMIUM_PATH}:{})});
let cases=0;
async function navigate(page, view) {
  const filter = page.locator(`[data-filter=${view}]`);
  const nav = page.locator(`[data-view=${view}]`);
  if (['favorites','videos','settings','links'].includes(view) && await page.locator('#mobileMoreButton').isVisible() && await page.locator('#mobileMoreButton').getAttribute('aria-expanded') !== 'true') await page.locator('#mobileMoreButton').click();
  if (['favorites','videos'].includes(view) && !(await nav.isVisible())) {
    await page.locator('[data-view=photos]').click();
    await filter.click();
  } else {
    await nav.click();
  }
}
try {
  const context=await browser.newContext({viewport:{width:1440,height:960},reducedMotion:'reduce',acceptDownloads:true});
  const page=await context.newPage(); const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto(origin); await page.locator('#signInButton').waitFor({state:'visible'});
  const defaults = await page.evaluate(() => window.galleryAppearance.read());
  assert.deepEqual(defaults, {mode:'dark',palette:'mono',style:'sidebar'});
  assert.equal(await page.locator('meta[name=theme-color]').getAttribute('content'),'#141414');
  assert.equal(await page.title(),brand);assert.equal(await page.locator('.loginBrand h1').textContent(),brand);
  await page.locator('#username').fill('fixture');await page.locator('#password').fill('fixture-only');await page.locator('#signInButton').click();
  await page.locator('body.authed').waitFor();await page.locator('.tile').first().waitFor();
  assert.equal(await page.locator('.day').count(),days.length,'all dates must reserve space before all photos arrive');
  assert((await page.locator('.tile').count())<media.length,'the design must retain virtual loading');
  const row=await page.locator('.tiles').first().evaluate(n=>{const columns=getComputedStyle(n).gridTemplateColumns.split(' ').length;return {end:n.getBoundingClientRect().right,last:n.querySelectorAll('.tile')[columns-1].getBoundingClientRect().right};});
  assert(Math.abs(row.end-row.last)<1,'the photo grid must fill the available width');
  assert((await page.locator('.timeline').boundingBox()).x >= row.end, 'the date scrubber must leave the last photo column clickable');
  await mkdir(new URL('../../.hallmark/shots',import.meta.url),{recursive:true});
  await page.screenshot({path:new URL('../../.hallmark/shots/web-redesign-desktop.png',import.meta.url).pathname});
  const actionColor=await page.locator('#uploadButton').evaluate(button=>({label:getComputedStyle(button.querySelector('span')).color,button:getComputedStyle(button).color}));assert.equal(actionColor.label,actionColor.button,'upload text must use the high-contrast action foreground');
  const navTop = await page.locator('[data-view=photos]').evaluate(n=>n.getBoundingClientRect().top);
  assert.equal((await page.locator('.sidebar').boundingBox()).width,200);
  assert.equal(await page.locator('[data-view=photos]').evaluate(n=>getComputedStyle(n).textDecorationLine),'underline');
  const fab = await page.locator('#uploadButton').evaluate(n=>({position:getComputedStyle(n).position,width:n.getBoundingClientRect().width,height:n.getBoundingClientRect().height,z:Number(getComputedStyle(n).zIndex)}));
  assert.equal(fab.position,'static');assert(fab.width>=44&&fab.height>=44);assert.equal(await page.locator('.titleBlock #uploadButton').count(),1);
  let picker = page.waitForEvent('filechooser');await page.locator('#uploadButton').click();let chooser=await picker;
  assert.equal(await chooser.element().getAttribute('id'),'uploadInput');await chooser.setFiles([]);
  await page.locator('.tile').first().click();await page.locator('#viewer[open]').waitFor();
  await page.locator('#viewerInfoButton').click();assert.equal(await page.locator('#viewerInfo').isVisible(),true);assert((await page.locator('#viewerInfoName').textContent()).includes('Photo-'));
  await page.locator('#nextButton').click({clickCount:3});
  assert.equal(await page.evaluate(()=>getSelection().toString()),'');
  assert.equal(await page.locator('#viewerName').textContent(),'');
  await page.keyboard.press('Escape');
  await page.locator('#selectPhotos').click();assert.equal(await page.locator('#selectPhotos').getAttribute('aria-pressed'),'true');
  await page.locator('.tile').first().click();assert.equal(await page.locator('#viewer').isVisible(),false);assert.equal(await page.locator('.tile.selected').count(),1);assert.equal(await page.locator('.tile.selected').getAttribute('aria-pressed'),'true');
  await page.locator('.selectionBar').getByRole('button',{name:'Clear',exact:true}).click();assert.equal(await page.locator('#selectPhotos').getAttribute('aria-pressed'),'false');
  await page.locator('.tile').first().click();await page.locator('#viewerShareButton').click();await page.locator('.temporaryShareDialog[open]').waitFor();assert.equal(await page.locator('#viewer').isVisible(),false,'sharing replaces the viewer instead of stacking dialogs');await page.keyboard.press('Escape');
  await page.locator('#search').fill('fixture-search');await page.waitForFunction(()=>document.querySelectorAll('.tile').length===2);await page.locator('#search').fill('');
  await navigate(page,'albums');await page.locator('.albumCover img').waitFor();
  await page.locator('.albumOpen').click();await page.locator('.albumHero').waitFor();assert.equal(await page.locator('.albumHero h2').textContent(),'<script>Fixture album</script>');assert.equal(await page.locator('.albumHero script').count(),0);
  await navigate(page,'links');await page.locator('#linksPanel').waitFor({state:'visible'});await page.getByText('No shared links.',{exact:true}).waitFor();
  await navigate(page,'drive');await page.locator('.driveRow').first().waitFor();
  await page.locator('.drivePreview pre').waitFor();
  assert.equal(await page.locator('[data-view=drive]').evaluate(n=>getComputedStyle(n).textDecorationLine),'underline');
  await page.screenshot({path:new URL('../../.hallmark/shots/web-sidebar-drive.png',import.meta.url).pathname});
  assert.equal(await page.locator('[data-view=photos]').evaluate(n=>n.getBoundingClientRect().top),navTop,'upload visibility must not move the navigation');
  const navGap=await page.locator('.sidebar').evaluate(n=>n.querySelector('[data-view=albums]').getBoundingClientRect().top-n.querySelector('[data-view=drive]').getBoundingClientRect().bottom);
  assert(navGap<=4,'Drive and Albums must have the same small gap as other tabs');
  picker=page.waitForEvent('filechooser');await page.locator('#driveUploadButton').click();chooser=await picker;
  assert.equal(await chooser.element().getAttribute('id'),'driveUploadInput');await chooser.setFiles([]);
  const previews=await page.locator('.driveRow:not(.folder) .drivePreview').evaluateAll(ns=>ns.map(n=>({height:n.getBoundingClientRect().height,width:n.getBoundingClientRect().width,open:n.closest('.driveOpen').getBoundingClientRect().width})));
  assert(previews.every(n=>n.height>=190&&n.width>=n.open-1),'file previews must occupy the full card, without flex shrinking');
  assert.equal(await page.evaluate(()=>window.__previewXss),undefined,'text preview must never execute HTML');
  const textCard=page.locator('.driveRow').filter({has:page.locator('strong',{hasText:'text.txt'})});
  const pdfCard=page.locator('.driveRow').filter({has:page.locator('strong',{hasText:'pdf.pdf'})});
  const driveBar=page.locator('#driveSelectionBar');
  assert.equal(await driveBar.isVisible(),false);
  assert.equal(await page.locator('.driveRow .download, .driveRow .delete, .driveRow .temporaryShare').count(),0);
  await textCard.locator('.driveOpen').click();
  assert.equal(await page.locator('#viewer').isVisible(),false,'one click selects without opening');
  assert.equal(await textCard.locator('.driveOpen').getAttribute('aria-pressed'),'true');
  assert.equal(await driveBar.isVisible(),true);
  await pdfCard.locator('.driveOpen').click({modifiers:['Control']});
  assert.equal(await page.locator('.driveRow.selected').count(),2,'Ctrl-click adds to selection');
  assert.equal(await driveBar.getByRole('button',{name:'Open',exact:true}).count(),0);
  await driveBar.getByRole('button',{name:'Share for 24 hours',exact:true}).click();
  await page.locator('.temporaryShareDialog[open]').waitFor();await page.keyboard.press('Escape');
  page.once('dialog',dialog=>dialog.dismiss());
  await driveBar.getByRole('button',{name:'Delete',exact:true}).click();
  assert.equal(await page.locator('.driveRow.selected').count(),2,'cancelling deletion preserves selection');
  await page.locator('#driveListView').click();
  assert.equal(await page.locator('.driveRow.selected').count(),2,'view switches preserve selection');
  await driveBar.getByRole('button',{name:'Clear',exact:true}).click();
  assert.equal(await driveBar.isVisible(),false);
  await page.locator('#driveGridView').click();
  const folderButton=page.locator('.driveRow.folder .driveOpen');
  const folderTop=(await folderButton.boundingBox()).y;
  await folderButton.click();
  assert.equal((await folderButton.boundingBox()).y,folderTop,'showing Drive actions must keep the clicked item in place');
  assert.equal(await driveBar.getByRole('button',{name:'Download',exact:true}).count(),0,'folder selection must not offer file-only actions');
  await driveBar.getByRole('button',{name:'Clear',exact:true}).click();
  await folderButton.dblclick();
  await page.locator('#driveEmpty').waitFor({state:'visible'});
  assert.equal(await driveBar.isVisible(),false,'folder navigation clears selection');
  await page.locator('#driveRootButton').click();
  await textCard.locator('.driveOpen').dblclick();
  await page.waitForFunction(()=>document.querySelector('#viewerText').textContent.includes('<script>'));
  assert((await page.locator('#viewerText').textContent()).includes('<script>'));
  await page.keyboard.press('Escape');
  await pdfCard.locator('.driveOpen').dblclick();
  await page.locator('#viewerFrame').waitFor();assert((await page.locator('#viewerFrame').getAttribute('src')).startsWith('blob:'));
  const download=page.waitForEvent('download');await page.locator('#downloadButton').click();assert.equal((await download).suggestedFilename(),'pdf.pdf');await page.keyboard.press('Escape');
  await page.locator('#driveListView').click();assert(await page.locator('#driveList').evaluate(n=>n.classList.contains('listMode')));
  await page.locator('#driveGridView').click();
  await navigate(page,'settings');
  await page.locator('#accountButton').click();assert.equal(await page.locator('[data-setting-panel=account]').isVisible(),true);assert.equal(await page.locator('#accountName').textContent(),'Fixture');await page.locator('[data-setting=appearance]').click();
  if (!(await page.locator('#morePalettes').evaluate(n=>n.open))) await page.locator('#morePalettes summary').click();
  const manifest=JSON.parse(await readFile(new URL('../../branding/appearance.json',import.meta.url),'utf8'));
  for(const width of [320,390,1440,2560]) {
    await page.setViewportSize({width,height:960});
    for(const style of manifest.styles) for(const palette of manifest.palettes) for(const mode of ['light','dark']) {
      await page.locator('#appearanceStyle').selectOption(style.id);
      await page.locator(`input[name=palette][value=${palette.id}]`).check();
      await page.locator('#appearanceMode').selectOption(mode);
      const layout=await page.evaluate(()=>({width:document.documentElement.scrollWidth,viewport:innerWidth,palette:document.documentElement.dataset.palette,style:document.documentElement.dataset.style,theme:document.documentElement.dataset.theme}));
      assert(layout.width<=layout.viewport,JSON.stringify(layout));assert.equal(layout.palette,palette.id);assert.equal(layout.style,style.id);assert.equal(layout.theme,mode);cases++;
    }
  }
  for(const width of [320,390,1440,2560]) {
    await page.setViewportSize({width,height:960});
    for(const style of manifest.styles) {
      await page.locator('#appearanceStyle').selectOption(style.id);
      for(const view of ['photos','drive','albums','favorites','videos']) {
        await navigate(page,view);
        await page.locator(view==='drive'?'#drivePanel':view==='albums'?'#albumsPanel':'#galleryPanel').waitFor({state:'visible'});
        assert((await page.evaluate(()=>document.documentElement.scrollWidth))<=width,`overflow: ${width}/${style.id}/${view}`);
        if(width>900) assert(await page.locator('[data-view=photos]').evaluate(n=>n.getBoundingClientRect().top>=n.closest('.sidebar').getBoundingClientRect().top),'desktop navigation must remain inside its sidebar');
        if(view==='drive') {
          await page.locator('.driveRow:not(.folder) .driveOpen').first().click();
          assert.equal(await driveBar.isVisible(),true);
          assert((await page.evaluate(()=>document.documentElement.scrollWidth))<=width,`selection toolbar overflow: ${width}/${style.id}`);
          const cards=await page.locator('.driveRow:not(.folder) .drivePreview').evaluateAll(ns=>ns.map(n=>n.getBoundingClientRect().height));
          assert(cards.every(h=>h>=(width<=600?160:190)),`collapsed preview: ${width}/${style.id}`);
          const button=await page.locator('#driveUploadButton').evaluate(n=>({rect:n.getBoundingClientRect().toJSON(),vw:innerWidth,vh:innerHeight,position:getComputedStyle(n).position}));
          assert.equal(button.position,'static');assert(button.rect.right<=button.vw&&button.rect.width>=44);
        }
        if(width===390&&style.id==='classic'&&view==='photos')await page.screenshot({path:new URL('../../.hallmark/shots/web-redesign-mobile.png',import.meta.url).pathname});
        cases++;
      }
      await navigate(page,'settings');
    }
  }
  await page.locator('#appearanceStyle').selectOption('classic');await page.locator('input[value=forest]').check();await page.locator('#appearanceMode').selectOption('system');
  await page.emulateMedia({colorScheme:'dark'});await page.waitForFunction(()=>document.documentElement.dataset.theme==='dark');assert.equal(await page.locator('html').getAttribute('data-theme'),'dark');
  const second=await context.newPage();await second.goto(origin);await second.evaluate(()=>window.galleryAppearance.set('galleryPalette','mono'));await page.waitForFunction(()=>document.documentElement.dataset.palette==='mono');
  await second.close();await page.reload();assert.equal(await page.locator('html').getAttribute('data-palette'),'mono');
  // Refreshing intentionally returns a browser to login: tokens remain memory-only.
  await page.locator('#signInButton').waitFor();
  await page.setViewportSize({width:390,height:844});
  assert((await page.evaluate(()=>document.documentElement.scrollWidth))<=390);
  assert.equal(errors.length,0,errors.join('\n'));
  assert(!calls.some(([method,p])=>method==='DELETE'||(method==='POST'&&p!=='/api/auth/login')),'visual checks must not mutate library data');
  await context.close();
  const desktop = await browser.newContext({ viewport: {width:1280,height:800} });
  await desktop.addInitScript(() => {window.__salkoDesktopSession = {token:'fixture-desktop-session'};});
  const desktopPage = await desktop.newPage();
  await desktopPage.goto(origin);
  await desktopPage.locator('body.authed').waitFor();
  assert.equal(await desktopPage.locator('#loginPanel').isVisible(),false,'desktop single sign-on must still bypass the login form after device approval');
  // Revisit Photos after scrolling the library: cached days must stay virtual.
  for (const day of days) {
    const section = desktopPage.locator(`.day[data-day="${day.day}"]`);
    await section.scrollIntoViewIfNeeded();
    await section.locator('.tile').first().waitFor({state:'attached'});
  }
  await navigate(desktopPage, 'settings');
  const mediaCalls = calls.filter(([,p])=>p==='/api/media').length;
  const restored = await desktopPage.evaluate(() => {
    document.querySelector('[data-view=photos]').click();
    return {tiles:document.querySelectorAll('#grid .tile').length,days:document.querySelectorAll('#grid .day').length};
  });
  assert.equal(restored.days, days.length, 'returning must preserve the full timeline');
  assert(restored.tiles < media.length / 4, `returning must not recreate all cached photos: ${restored.tiles}`);
  await desktopPage.locator('.tile').first().waitFor({state:'attached'});
  await desktopPage.setViewportSize({width:390,height:800});
  await desktopPage.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const reservation = await desktopPage.locator(`.day[data-day="${days[40].day}"] .tiles`).evaluate(tiles => {
    const style = getComputedStyle(tiles);
    const rows = Math.ceil(Number(tiles.parentElement.dataset.count) / style.gridTemplateColumns.split(' ').length);
    return {children:tiles.childElementCount,height:tiles.getBoundingClientRect().height,expected:rows*parseFloat(style.gridAutoRows)+(rows-1)*parseFloat(style.rowGap)};
  });
  assert.equal(reservation.children, 0, 'distant cached days must remain empty after resizing');
  assert(Math.abs(reservation.height-reservation.expected)<1, `resizing must update empty cached day reservations: ${JSON.stringify(reservation)}`);
  await desktopPage.setViewportSize({width:1280,height:800});
  const cachedDay = desktopPage.locator(`.day[data-day="${days[40].day}"]`);
  await cachedDay.scrollIntoViewIfNeeded();
  await cachedDay.locator('.tile').first().waitFor({state:'attached'});
  assert.equal(calls.filter(([,p])=>p==='/api/media').length, mediaCalls, 'cached days must repaint without refetching');
  await desktop.close();
  console.log(`design browser check passed: ${cases} appearance layouts; branding, login, virtual dates, viewer, safe text/PDF previews, download, mode, persistence and cross-window propagation`);
} finally {await browser.close();await new Promise(resolve=>server.close(resolve));}
