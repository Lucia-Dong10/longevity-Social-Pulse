const express = require('express')
const cors = require('cors')
const dotenv = require('dotenv')
const cron = require('node-cron')
const axios = require('axios')

dotenv.config()

/* 查看AI模型是否调用成功
console.log('[LLM]', {
  provider: process.env.LLM_PROVIDER,
  openai: process.env.OPENAI_API_KEY ? 'ok:***' + process.env.OPENAI_API_KEY.slice(-4) : 'missing',
  deepseek: process.env.DEEPSEEK_API_KEY ? 'ok:***' + process.env.DEEPSEEK_API_KEY.slice(-4) : 'missing',
  model: process.env.OPENAI_MODEL || process.env.DEEPSEEK_MODEL
})
*/

const app = express()
app.use(cors())
app.use(express.json())

const PORT = process.env.PORT || 4000

// 最近一次“云图快照”
let latest = []
// 历史快照（每次抓取后的 data）
let history = []                // [{ ts, data:[...] }]
const HISTORY_MAX = 48          // 24h * 每30min一次 = 48 个

function pushSnapshot(data) {
  const snap = { ts: Date.now(), data }
  history.push(snap)
  if (history.length > HISTORY_MAX) history.shift()
  latest = data
}

// 分词
// —— English 停用词（选了一批常见的，后续可继续补）
const STOP = new Set([
  'a','an','the','and','or','but','if','then','else','when','while','where','which','who','whom','whose',
  'i','you','he','she','it','we','they','me','him','her','them','my','your','his','their','our',
  'is','am','are','was','were','be','been','being','do','does','did','doing','have','has','had',
  'this','that','these','those','there','here','now','well','very','more','most','much','many',
  'some','any','each','both','either','neither','own','same','such','into','over','under','again',
  'just','like','how','what','why','where','when','who','whom','whose','can','could','should','would',
  'will','shall','may','might','not','no','nor','only','too','also','out','in','on','off','up','down',
  'about','above','below','between','before','after','during','until','from','to','of','for','with',
  'get','got','make','made','see','seen','use','used','using','new','one','two','first','last',
  // 否定缩写分裂出来的残片
  'don','doesn','didn','isn','aren','wasn','weren','haven','hasn','hadn','won','wouldn','shouldn','can\'t','cant',
  // url/噪声
  'http','https','co','www','com','rt'
])

// —— 领域短语（先做一个最常用的小词典）
const PHRASES = [
  'stem cell','gene therapy','clinical trial','phase 1','phase 2','phase 3',
  'series a','series b','seed round','ipo','fda','nih grant',
  'xenotransplantation','bioprinting','cryopreservation','telomere','senolytics',
  'aav','crispr','rapamycin','metformin','nad+','sirtuin','mitochondria',
  'digital twin','life extension','longevity biotech'
]

function tokenize(t){
  return t.toLowerCase()
    .replace(/https?:\/\/\S+/g,' ')
    .replace(/[^a-z0-9\s\-#]/gi,' ')
    .split(/\s+/)
    .map(w=>w.replace(/^#/,''))
    .filter(w=>w && !STOP.has(w) && w.length>2)
}

// 计算词权重
function computeWeights(posts){
  const cnt = new Map(), eng = new Map(), samples = new Map()
  const entity = new Set(['senolytics','telomere','xenotransplantation','bioprinting','cryopreservation','aav','series','funding','trial','fda','longevity','anti-aging','stem','cell','digital','twin'])
  for(const p of posts){
    const terms = Array.from(new Set(tokenize(p.text)))
    for(const t of terms){
      cnt.set(t,(cnt.get(t)||0)+1)
      eng.set(t,(eng.get(t)||0)+(p.likes||0)+(p.retweets||0)+(p.comments||0))
      if(!samples.has(t)) samples.set(t,[])
      const arr = samples.get(t)
      if(arr.length<3) arr.push({ id:p.id, source:p.platform, url:p.url, ts:p.ts, excerpt:p.text.slice(0,200) })
    }
  }
  const norm = x => 1/(1+Math.exp(-0.1*(x-5)))
  const log1p = x => Math.log(1+(x||0))
  const data = []
  for(const [term,count] of cnt.entries()){
    const e = eng.get(term)||0
    const boost = entity.has(term) ? 1 : 0
    const weight = norm(0.55*count + 0.2*log1p(e) + 0.25*boost)
    data.push({ term, weight, count, engagement:e, entities: boost?['entity']:[], samples:samples.get(term) })
  }
  data.sort((a,b)=>b.weight-a.weight)
  return data.slice(0,100)
}

// —— 一句话总结的内存缓存（减少重复花费）
const summaryCache = new Map() // key: term -> { ts, summary }
const SUMMARY_TTL_MS = 20 * 60 * 1000 // 20 分钟缓存

function cacheGet(term){
  const v = summaryCache.get(term)
  if (!v) return null
  if (Date.now() - v.ts > SUMMARY_TTL_MS) { summaryCache.delete(term); return null }
  return v.summary
}
function cacheSet(term, summary){
  summaryCache.set(term, { ts: Date.now(), summary })
}

// —— LLM 调用：OpenAI 或 DeepSeek（二选一）
async function llmSummarize(term, snippets){
  const provider = (process.env.LLM_PROVIDER || '').toLowerCase()
  const sys = 'You are a concise analyst for social-media chatter in longevity/biotech. Output ONE short Chinese sentence (≤40 Chinese characters), plain text only.'
  const user = [
    `关键词: ${term}`,
    '以下是若干代表帖/摘要片段，请概括人们在讨论的「共同焦点」：',
    snippets.map((s,i)=>`${i+1}. ${s}`).join('\n')
  ].join('\n')

  // 优先用 provider；如果没设，就按 openai 优先
  if (provider === 'deepseek' || (!provider && process.env.DEEPSEEK_API_KEY && !process.env.OPENAI_API_KEY)) {
    const key = process.env.DEEPSEEK_API_KEY
    const model = process.env.DEEPSEEK_MODEL || 'deepseek-chat'
    if (!key) return '（未配置 DeepSeek API Key）'
    try {
      const resp = await axios.post(
        'https://api.deepseek.com/chat/completions',
        { model, messages: [{role:'system', content: sys}, {role:'user', content: user}], temperature: 0.2, max_tokens: 100 },
        { headers: { 'Authorization': `Bearer ${key}`, 'Content-Type': 'application/json' } }
      )
      const txt = resp && resp.data && resp.data.choices && resp.data.choices[0] && resp.data.choices[0].message && resp.data.choices[0].message.content
      return (txt || '').trim()
    } catch (e) {
      const status = e.response?.status
      const body = e.response?.data || e.message
      //console.error('[deepseek] error:', e.response?.data || e.message)
      console.error('[deepseek] error:', status, body)
      return '（DeepSeek 调用失败，请稍后重试）'
    }
  } else {
    const key = process.env.OPENAI_API_KEY
    const model = process.env.OPENAI_MODEL || 'gpt-4o-mini'
    if (!key) return '（未配置 OpenAI API Key）'
    try {
      const resp = await axios.post(
        'https://api.openai.com/v1/chat/completions',
        { model, messages: [{role:'system', content: sys}, {role:'user', content: user}], temperature: 0.2, max_tokens: 100 },
        { headers: { 'Authorization': `Bearer ${key}`, 'Content-Type': 'application/json' } }
      )
      const txt = resp && resp.data && resp.data.choices && resp.data.choices[0] && resp.data.choices[0].message && resp.data.choices[0].message.content
      return (txt || '').trim()
    } catch (e) {
      const status = e.response?.status
      const body = e.response?.data || e.message
      //console.error('[openai] error:', e.response?.data || e.message)
      console.error('[openai] error:', status, body)
      return '（OpenAI 调用失败，请稍后重试）'
    }
  }
}

const tokenCache = { token: null, exp: 0 }
const sleep = ms => new Promise(r => setTimeout(r, ms))

async function getRedditToken() {
  const now = Date.now()
  if (tokenCache.token && now < tokenCache.exp - 10_000) return tokenCache.token
  const id = process.env.REDDIT_CLIENT_ID
  const sec = process.env.REDDIT_SECRET
  const ua = process.env.REDDIT_USER_AGENT || 'immortal-pulse/0.1'
  const resp = await axios.post(
    'https://www.reddit.com/api/v1/access_token',
    new URLSearchParams({ grant_type: 'client_credentials' }).toString(),
    {
      headers: {
        'User-Agent': ua,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      auth: { username: id, password: sec } // Basic Auth
    }
  )
  tokenCache.token = resp.data.access_token
  tokenCache.exp = Date.now() + (resp.data.expires_in || 3600) * 1000
  return tokenCache.token
}


// 真实抓取 Reddit
async function fetchFromReddit(keywords) {
  const posts = []
  const subs = (process.env.REDDIT_SUBS || 'longevity,antiaging,LifeExtension,gerontology,biotech,biology,transhumanism')
                .split(',').map(s => s.trim()).filter(Boolean)
  const ua = process.env.REDDIT_USER_AGENT || 'immortal-pulse/0.1'
  const token = await getRedditToken()
  const query = (keywords && keywords.length)
    ? keywords.map(k => `"${k}"`).join(' OR ')
    : '"longevity" OR "anti-aging" OR "senolytics" OR "gene therapy" OR "stem cell" OR "telomere"'

  for (const sub of subs) {
    const url = `https://oauth.reddit.com/r/${sub}/search?restrict_sr=1&sort=new&t=week&limit=25&q=${encodeURIComponent(query)}`
    let tries = 0
    while (tries < 3) {
      try {
        const resp = await axios.get(url, {
          headers: { 'Authorization': `Bearer ${token}`, 'User-Agent': ua }
        })
        const items = resp.data?.data?.children || []
        for (const it of items) {
          const d = it.data || {}
          const text = `${d.title || ''} ${d.selftext || ''}`.trim()
          posts.push({
            id: `rd_${d.id}`,
            platform: 'reddit',
            text,
            ts: (d.created_utc ? d.created_utc * 1000 : Date.now()),
            url: `https://www.reddit.com${d.permalink || ''}`,
            likes: d.ups || 0,
            retweets: 0,
            comments: d.num_comments || 0,
          })
        }
        break  // 成功就退出重试循环
      } catch (e) {
        const status = e.response?.status
        if (status === 401) { // token 失效 → 重新获取一次
          tokenCache.token = null
          await getRedditToken()
        }
        if (status === 429) {
          const ra = Number(e.response?.headers?.['retry-after']) || 2
          console.warn('[reddit] 429, backoff', ra, 's on', sub)
          await sleep(ra * 1000 * (tries + 1)) // 退避加倍
          tries++
          continue
        }
        console.error('[reddit] request error:', sub, e.message)
        break
      }
    }
    // 每个子版块之间停 1s，降低触发概率
    await sleep(1000)
  }
  return posts
}



// 2) 汇总：以后可再加 Twitter/X
async function fetchSocialReal(keywords) {
  const rd = await fetchFromReddit(keywords)
  return rd
}

// Mock 数据
/*
function mockFetch(){
  const kw = (process.env.KEYWORDS||'longevity,senolytics,telomere').split(',').map(s=>s.trim())
  const now = Date.now()
  const posts=[]
  for(const k of kw){
    posts.push(
      { id:'x_'+k+'_1', platform:'x', text:`New study on ${k} shows promising results in clinical trial. #${k} longevity biotech`, ts:now, url:'https://x.com/example', likes:30, retweets:5, comments:3 },
      { id:'rd_'+k+'_1', platform:'reddit', text:`Discussion: Is ${k} the next big thing in anti-aging? funding and FDA updates.`, ts:now, url:'https://reddit.com/r/example', likes:15, comments:10 }
    )
  }
  latest = computeWeights(posts)
  console.log(`[ingest] snapshot size=${latest.length}`)
}
*/

// 用真实抓取替换 mock
async function runIngestionReal() {
  const keywords = (process.env.KEYWORDS || 'longevity,senolytics,telomere')
    .split(',').map(s => s.trim()).filter(Boolean)
  const posts = await fetchSocialReal(keywords)
  // latest = computeWeights(posts)
  pushSnapshot(computeWeights(posts))
  console.log(`[ingest] real snapshot size=${latest.length}`)
}


// 定时任务（默认每1分钟），启动时也跑一次
const cronExpr = process.env.CRON || '*/1 * * * *'
runIngestionReal()  // mockFetch()
cron.schedule(cronExpr, runIngestionReal)  //mockFetch

// 运行时配置（替代 .env 里写死的 KEYWORDS / CRON）
let config = {
  interval: process.env.CRON || '*/30 * * * *',          // cron 表达式
  keywords: (process.env.KEYWORDS || 'longevity,senolytics,telomere').split(',').map(s=>s.trim()),
  subs: (process.env.REDDIT_SUBS || 'longevity,antiaging,LifeExtension,gerontology,biotech').split(',').map(s=>s.trim())
}

let job = null
function startJob(expr) {
  if (job) job.stop()
  job = cron.schedule(expr, runIngestionReal)  // 你已有的抓取函数
}
startJob(config.interval)



// API
app.get('/api/health', (req,res)=> res.json({ ok:true, items:latest.length }))
// 最新云图（latest）
app.get('/api/cloud', (req, res) => {
  const last = history.length ? history[history.length - 1] : null
  res.json(last ? last.data : (latest || []))   // 有历史就用历史最后一条；否则退回内存 latest
})
// 列出快照（给前端渲染滑块用）
app.get('/api/cloud/snapshots', (req,res) => {
  // 为了轻量，只返回 ts 和 size
  const list = history.map((s, i) => ({ idx: i, ts: s.ts, size: s.data.length }))
  res.json(list)
})

// 按索引取历史快照的数据
app.get('/api/cloud/by', (req,res) => {
  const i = parseInt(req.query.idx, 10)
  if (isNaN(i) || i < 0 || i >= history.length) return res.json([])
  res.json(history[i].data)
})

// 趋势从 history 里算
app.get('/api/term/:term', (req,res)=>{
  const term = (req.params.term || '').toLowerCase()
  const trend = []
  for (const s of history) {
    const item = s.data.find(d => d.term === term)
    if (item) trend.push({ ts: s.ts, weight: item.weight, count: item.count })
  }
  const latestItem = latest.find(d => d.term === term)
  res.json({
    overview: latestItem ? `Recent buzz around "${term}" count=${latestItem.count}.` : 'No data.',
    trend, samples: latestItem?.samples || []
  })
})

// 一句话总结：根据当前“最新快照”里的 samples 生成
app.get('/api/term/:term/summary', async (req, res) => {
  const term = (req.params.term || '').toLowerCase()
  // 选最新快照中的该词
  const latestSnap = history.length ? history[history.length - 1] : { data: latest || [] }
  const item = (latestSnap.data || []).find(d => d.term === term)

  if (!item || !item.samples || item.samples.length === 0) {
    return res.json({ summary: '当前没有足够样本来生成总结。' })
  }

  // 先读缓存
  const cached = cacheGet(term)
  if (cached) return res.json({ summary: cached, cached: true })

  // 收集代表帖文本（做个长度限制，避免超长）
  const texts = item.samples.map(s => (s.excerpt || '')).filter(Boolean)
  const joined = texts.join('\n').slice(0, 1800) // 截断到 ~1800 字符

  const summary = await llmSummarize(term, [joined])
  cacheSet(term, summary)
  res.json({ summary })
})

// 改抓取函数里用 config.keywords / config.subs（不再读 .env）
app.get('/api/config', (req,res)=> res.json(config))

app.post('/api/config', (req,res) => {
  const { keywords, interval, subs } = req.body || {}
  if (Array.isArray(keywords) && keywords.length) config.keywords = keywords
  if (Array.isArray(subs) && subs.length)         config.subs = subs
  if (interval) { startJob(interval); config.interval = interval }
  res.json({ ok:true, config })
})

// Chat 端点：把用户一句话解析成配置更新
app.post('/api/chat', async (req,res) => {
  const text = (req.body?.text || '').trim()

  // 简单解析：关注关键词
  let kMatch = text.match(/(关注|监控|追踪)[:：]?\s*(.+)/)
  // 解析频率：每10m/每10分钟/每1h
  let fMatch = text.match(/每\s*(\d+)\s*(m|分钟|min|h|小时)/i)

  const updates = {}
  if (kMatch) {
    const kws = kMatch[2].split(/[，,;\s]+/).map(s=>s.trim()).filter(Boolean)
    if (kws.length) updates.keywords = kws
  }
  if (fMatch) {
    const n = parseInt(fMatch[1],10)
    const unit = fMatch[2].toLowerCase()
    const cronExpr = (unit.startsWith('h')) ? `0 */${n} * * *` : `*/${n} * * * *`
    updates.interval = cronExpr
  }

  // 应用更新
  if (Object.keys(updates).length) {
    if (updates.keywords) config.keywords = updates.keywords
    if (updates.interval) { startJob(updates.interval); config.interval = updates.interval }
    await runIngestionReal() // 立即跑一次给用户即时反馈（可选）
    return res.json({ reply: `已更新：关键词=${config.keywords.join(', ')}；频率=${config.interval}` })
  }

  // 返回当前状态
  res.json({ reply: `当前监控关键词：${config.keywords.join(', ')}；抓取频率：${config.interval}` })
})

app.listen(PORT, ()=> console.log(`server on :${PORT}`))
