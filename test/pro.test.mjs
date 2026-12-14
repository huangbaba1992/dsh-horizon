import test from 'node:test'
import assert from 'node:assert/strict'
import {normalizeMode} from '../lib/jobs.js'
import {applyTopics,topics} from '../lib/topics.js'
import {rankRaw} from '../desk/src/pool.js'
test('扩展订阅可开关，不改原有订阅',()=>{
 const original={name:'AI',enabled:true,url:'https://example.org/feed'}
 const cfg={sources:{rss:[{...original}]}}
 for(const selected of [topics.map(x=>x[0]),[],['消费数码']])applyTopics(cfg,selected)
 assert.deepEqual(cfg.sources.rss[0],original)
 assert.equal(cfg.sources.rss.filter(x=>x.enabled).length,3)
})
test('旧的生成请求只能抓取，分类不跨题补位',()=>{
 assert.equal(normalizeMode('full'),'fetch')
 const rows=topics.map(([name,q])=>({title:name+q,metadata:{feed_name:'地平线 Pro · '+name},content:'普通用户实际使用过程中可以根据个人情况选择是否接受新的服务。公开测试预计将持续三周，后续以正式通知为准。'}))
 assert.equal(rankRaw(rows).items.filter(x=>x.selected).length,7)
 const pool=rankRaw(rows,['汽车出行','消费数码'])
 assert.equal(pool.items.length,2)
 assert.equal(pool.countsByType['机器人'],1)
 assert.equal(pool.countsByType['人工智能'],0)
 assert.deepEqual(pool.items.map(x=>x.section).sort(),['汽车出行','消费数码'].sort())
})

import {needsChinese, translate} from '../desk/src/editor.js'
test('AI 大模型订阅可独立开关，识别模型新闻并保留外文原稿',()=>{
 const cfg={sources:{rss:[]}}
 applyTopics(cfg,['AI 大模型'])
 assert.match(decodeURIComponent(cfg.sources.rss[0].url),/大语言模型/)
 applyTopics(cfg,[])
 assert.equal(cfg.sources.rss[0].enabled,false)
 const rows=[
  {title:'Anthropic releases a new Claude model',content:'The new model will become available to users later this week.'},
  {title:'通义千问发布新版语言模型',content:'新版本支持更长的上下文，用户可以在网页上试用这些功能，后续还将开放更多服务。'}
 ]
 const {items,countsByType}=rankRaw(rows,['AI 大模型'])
 assert.equal(countsByType['AI 大模型'],2)
 assert.equal(needsChinese(items[0]),false)
 assert.equal(needsChinese(items[1]),true)
 assert.equal(items[1].headline,rows[0].title)
})
test('翻译拒绝英文结果，保留专名',async()=>{
 const mock=body=>({llm:{async *stream(){yield {type:'text-delta',index:0,text:JSON.stringify({title:'Claude 用户调查',body})};yield {type:'finish',reason:{kind:'stop'}}}}})
 const options={headline:'Claude study',original:'Survey of Claude users',provider:'mock',model:'test'}
 await assert.rejects(translate(mock('Survey of Claude users'),options),/中文译文/)
 assert.equal((await translate(mock('受访者使用 Claude。'),options)).body,'受访者使用 Claude。')
})

import {readFileSync} from 'node:fs'
import {runInNewContext} from 'node:vm'
test('采集范围保存后创作页按相同类别选稿，历史组合不受排列顺序影响',()=>{
 const src=readFileSync(new URL('../client.js',import.meta.url),'utf8')
 const bundle=src.slice(src.indexOf('var topics = ['),src.indexOf('var themes = {'))
 const ui=runInNewContext(bundle+';({configuredSections,applyTopics,sameSections})')
 const cfg={sources:{rss:[{name:'原始来源',enabled:true}]}}
 const names=['AI 大模型','消费数码','互联网商业','机器人','芯片硬件']
 ui.applyTopics(cfg,names)
 assert.deepEqual([...ui.configuredSections(cfg)],names)
 assert.ok(ui.sameSections(ui.configuredSections(cfg),[...names].reverse()))
 assert.ok(!ui.sameSections(undefined,names))
 ui.applyTopics(cfg,['机器人'])
 assert.deepEqual([...ui.configuredSections(cfg)],['机器人'])
 const rows=names.map(name=>({metadata:{feed_name:'地平线 Pro · '+name},title:name+'发布本周最新消息',content:'新功能已经开放，用户可以在客户端内使用，后续还有更多功能等待开放，请以正式通知为准。'}))
 assert.deepEqual(rankRaw(rows,ui.configuredSections(cfg)).items.map(x=>x.section),['机器人'])
 ui.applyTopics(cfg,[])
 assert.deepEqual([...ui.configuredSections(cfg)],[])
 assert.equal(cfg.sources.rss[0].enabled,true)
})
