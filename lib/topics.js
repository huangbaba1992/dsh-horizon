export const topics=[
 ["AI 大模型","大语言模型 OR 多模态模型 OR 大模型 OR ChatGPT OR Claude OR DeepSeek OR Gemini OR 通义千问",/大模型|语言模型|多模态模型|视频模型|基础模型|大语言模型|GPT|DeepSeek|Claude|Gemini|OpenAI|Anthropic|千问|Qwen|Llama|智谱|Kimi|豆包大模型|\bLLMs?\b|language models?/i],
 ['消费数码','手机 OR 平板 OR 智能穿戴 OR 相机',/手机|相机|耳机|平板|笔记本|iPhone|Pixel|Android|MacBook/i],
 ['汽车出行','新能源汽车 OR 高铁 OR 智驾 OR 动力电池',/汽车|出行|高铁|智驾|电动车|Tesla|EVs?\b|无人驾驶/i],
 ['科学探索','航天 OR 天文 OR 科学发现 OR 深海',/卫星|火箭|航天|科学家|太空|天文|研究发现|NASA|SpaceX/i],
 ['互联网商业','电商 OR 互联网平台 OR 消费趋势',/电商|平台经济|外卖|零售|收购|上市公司|营收|财报|并购/],
 ['职场教育','就业 OR 职场 OR 教育改革',/教育|职场|就业|学校|大学生|裁员|招聘|工作制/],
 ['机器人','人形机器人 OR 具身智能 OR 无人机',/机器人|具身智能|无人机|robotics?|drones?/i],
 ['游戏文娱','游戏新作 OR 影视 OR 电竞',/游戏|电影|电竞|文娱|任天堂|Steam|gaming/i],
 ['健康生活','健康科普 OR 运动健身 OR 睡眠研究',/健康|睡眠|健身|运动医学|营养/],
 ['能源环境','储能 OR 光伏 OR 清洁能源 OR 气候变化',/新能源|光伏|气候|储能|环保|核聚变/],
 ['芯片硬件','半导体 OR 芯片 OR 显卡',/芯片|显卡|半导体|处理器|GPU|CPU|Nvidia/i]]
export const prefix='地平线 Pro · '
const direct={
 '消费数码':['IT之家','https://www.ithome.com/rss/'],
 '汽车出行':['Electrek','https://electrek.co/feed/'],
 '科学探索':['ScienceDaily','https://www.sciencedaily.com/rss/top/science.xml']
}
export function applyTopics(cfg,selected){
 const rss=cfg.sources.rss??=[]
 for(const [name,q] of topics){
 const feed=direct[name]
 if(feed){
 const [label,url]=feed
 const managed=rss.find(x=>x.name===prefix+label)
 if(managed)managed.enabled=selected.includes(name)
 else if(selected.includes(name)&&!rss.some(x=>x.url===url))rss.push({name:prefix+label,url,enabled:true,category:name,profile:'tech-news'})
 }
 let row=rss.find(x=>x.name===prefix+name)
 if(!row&&selected.includes(name)){
 row={name:prefix+name,url:'https://news.google.com/rss/search?q='+encodeURIComponent(q)+'&hl=zh-CN&gl=CN&ceid=CN:zh-CN',category:name,profile:'tech-news'}
 rss.push(row)
 }
 if(row)row.enabled=selected.includes(name)
 }
 return cfg
}
