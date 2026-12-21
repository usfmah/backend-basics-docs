import {chromium} from 'playwright'
import {preview} from 'vite'
import {readFileSync} from 'node:fs'
import assert from 'node:assert/strict'
const {lessons}=JSON.parse(readFileSync('../course/v2/course-index.json'))
const site=process.argv[2]?null:await preview({preview:{host:'127.0.0.1',port:4188,strictPort:true}})
const base=process.argv[2]??'http://127.0.0.1:4188/backend-basics-docs/'
const browser=await chromium.launch({executablePath:process.env.CHROME||undefined})
try{
 const page=await browser.newPage({viewport:{width:1440,height:960},permissions:['clipboard-read','clipboard-write']})
 const errors=[]
 page.on('pageerror',e=>errors.push(e.message))
 page.on('response',r=>{if(r.url().startsWith(base)&&r.status()>=400)errors.push(r.url())})
 await page.route('https://fonts.**',r=>r.abort())
 page.setDefaultTimeout(12000)
 await page.goto(base,{waitUntil:'domcontentloaded'})
 await page.waitForSelector('.unit-row')
 assert.equal(await page.locator('.unit-row').count(),lessons.length)
 const search=page.getByLabel('Search lessons')
 await search.fill('unreferenced keys')
 await page.locator('.lesson-nav-item').first().click()
 await page.waitForURL('**/#/lesson/objects')
 await page.waitForSelector('.diagram-svg svg')
 await page.locator('.complete-btn').click()
 await page.locator('.theme-switch').click()
 await page.locator('.comparison select').selectOption('src/objects.ts')
 await page.locator('.comparison .code-copy-btn').click()
 await page.getByText('Copied',{exact:true}).waitFor()
 await page.reload({waitUntil:'domcontentloaded'})
 await page.waitForSelector('html.light .complete-btn.completed')
 for(const l of lessons){
 await page.goto(base+'#/lesson/'+l.id,{waitUntil:'domcontentloaded'})
 await page.getByRole('heading',{level:1,name:l.title,exact:true}).waitFor()
 if(readFileSync('../course/v2/'+l.contentFile,'utf8').includes('```mermaid'))await page.waitForSelector('.diagram-svg svg')
 assert.ok(await page.locator('.prose-content').count(),l.id)
 assert.equal(await page.locator('.diagram-error').count(),0)
 await page.setViewportSize({width:375,height:760})
 const width=await page.evaluate(()=>document.documentElement.scrollWidth)
 assert.ok(width<=375,l.id+' mobile width '+width)
 }
 await page.getByLabel('Open course navigation').click()
 await page.waitForSelector('.sidebar-open')
 await page.goto(base+'?archive#/lesson/01-concepts')
 await page.waitForSelector('.lesson-article h1')
 assert.equal(await page.locator('.complete-btn.completed').count(),0)
 assert.deepEqual(errors,[])
 console.log('Passed',base,lessons.length,'lesson routes, archive, search, diagrams, mobile, copy, theme and progress')
}finally{await browser.close();await site?.close()}
