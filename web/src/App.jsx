import { useEffect, useState } from 'react'
import axios from 'axios'
import ReactECharts from 'echarts-for-react'
import 'echarts-wordcloud'

function WordCloud({ data, onClick }) {
  const option = {
    tooltip: { show: true, formatter: p => `${p.name} · ${p.data.count}` },
    series: [{
      type: 'wordCloud',
      gridSize: 10,
      sizeRange: [16, 72],
      rotationRange: [0, 0],
      shape: 'circle',
      textStyle: { emphasis: { shadowBlur: 10 } },
      data: data.map(d => ({
        name: d.term,
        value: Math.round(d.weight * 100),
        count: d.count,
        cat: d.cat
      }))
    }]
  }
  return (
    <ReactECharts
      option={option}
      style={{ height: 520 }}
      onEvents={{ click: (p) => onClick?.(p.name) }}
    />
  )
}

function ChatPanel({ onUpdated }) {
  const [text, setText] = useState('');
  const [msgs, setMsgs] = useState([
    { role: 'assistant', content: '你可以用自然语言调整监控，例如：关注 senolytics, gene therapy；每10分钟' }
  ]);
  const [sending, setSending] = useState(false);

  async function send() {
    const t = text.trim();
    if (!t) return;
    setMsgs(m => [...m, { role:'user', content: t }]);
    setText(''); setSending(true);
    try {
      const r = await axios.post('/api/chat', { text: t });
      const reply = r.data?.reply || 'OK';
      setMsgs(m => [...m, { role:'assistant', content: reply }]);
      // ✅ 通知父组件“配置信息已更新”，刷新到最新快照
      setTimeout(() => onUpdated?.(), 200);
    } catch (e) {
      setMsgs(m => [...m, { role:'assistant', content: '更新失败，请重试' }]);
    } finally {
      setSending(false);
    }
  }
  function onKeyDown(e) {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      send();
    }
  }

  return (
    <div style={{ border: '1px solid #333', borderRadius: 12, padding: 12, background: '#0b0b0b' }}>
      <div style={{ maxHeight: 140, overflowY: 'auto', fontSize: 14, marginBottom: 8 }}>
        {msgs.map((m, i) => (
          <div key={i} style={{ whiteSpace: 'pre-wrap', color: m.role === 'user' ? '#eee' : '#9be' }}>
            {m.role === 'user' ? '你：' : '系统：'}{m.content}
          </div>
        ))}
      </div>
      <div style={{ display: 'flex', gap: 8 }}>
        <textarea
          value={text}
          onChange={e => setText(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder="例如：关注 senolytics, gene therapy；每10分钟"
          rows={2}
          style={{ flex: 1, background: '#111', color: '#ddd', border: '1px solid #333', borderRadius: 8, padding: 8 }}
        />
        <button
          onClick={send}
          disabled={sending}
          style={{ width: 96, background: '#2563eb', color: '#fff', border: 'none', borderRadius: 8, cursor: 'pointer' }}
        >
          {sending ? '发送中…' : '发送'}
        </button>
      </div>
    </div>
  );
}



export default function App() {
  const [data, setData] = useState([])
  const [term, setTerm] = useState(null)
  const [detail, setDetail] = useState(null)

  // 一句话总结
  const [oneLine, setOneLine] = useState('')
  const [loadingSummary, setLoadingSummary] = useState(false)

  // 时间滑块所需
  const [snaps, setSnaps] = useState([])   // [{idx, ts, size}]
  const [idx, setIdx] = useState(0)        // 当前选中的快照索引
  const [tsText, setTsText] = useState('') // 显示时间

  // 拉取快照列表
  async function loadSnapshots() {
    const res = await axios.get('/api/cloud/snapshots')
    const arr = res.data || []
    setSnaps(arr)
    if (arr.length) {
      const latestIdx = arr[arr.length - 1].idx
      // 如果当前不在“回放模式”，就跟随最新
      if (idx == null || idx === snaps.length - 1) {
        await loadByIdx(latestIdx, arr)
      }
    } else {
      // 没有历史时回退到最新接口
      const r2 = await axios.get('/api/cloud')
      setData(r2.data || [])
      setIdx(0); setTsText('latest')
    }
  }

  // 按索引加载某次快照
  async function loadByIdx(i, arrOpt) {
    const res = await axios.get('/api/cloud/by', { params: { idx: i } })
    setData(res.data || [])
    setIdx(i)
    const arr = arrOpt || snaps
    const meta = arr.find(s => s.idx === i)
    setTsText(meta ? new Date(meta.ts).toLocaleString() : '')
  }

  async function refreshToLatest() {
    const res = await axios.get('/api/cloud/snapshots');
    const arr = res.data || [];
    setSnaps(arr);
    if (arr.length) {
      const latestIdx = arr[arr.length - 1].idx;
      await loadByIdx(latestIdx, arr);   // 跳到最新
    } else {
      const r2 = await axios.get('/api/cloud');
      setData(r2.data || []);
      setIdx(0); setTsText('latest');
    }
    // 清右侧旧状态，避免看到旧的词/总结
    setTerm(null); setDetail(null); setOneLine('');
  }


  // 详情
  async function loadDetail(t) {
    setTerm(t)
    setOneLine('')
    const [dRes, sRes] = await Promise.allSettled([
      axios.get(`/api/term/${encodeURIComponent(t)}`),
      (async () => {
        setLoadingSummary(true)
        try {
          const r = await axios.get(`/api/term/${encodeURIComponent(t)}/summary`)
          return r
        } finally {
          setLoadingSummary(false)
        }
      })()
    ])

    if (dRes.status === 'fulfilled') setDetail(dRes.value.data)
    if (sRes.status === 'fulfilled') setOneLine(sRes.value.data?.summary || '')
  }

  // 初始化：加载快照列表，并每 60s 刷新一次（便于“追新”）
  useEffect(() => {
    loadSnapshots()
    const id = setInterval(loadSnapshots, 60_000)
    return () => clearInterval(id)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return (
    <div style={{ color:'#ddd', background:'#111', minHeight:'100vh', display:'flex', flexDirection:'column' }}>
      {/* 顶部：两列布局（词云 + 详情） */}
      <div style={{ display:'grid', gridTemplateColumns:'2fr 1fr', gap:16, padding:24, flex: '1 1 auto' }}>
        <div>
          <h2>Longevity Social Pulse · WordCloud</h2>
          <p style={{color: '#999'}}>每分钟自动更新 · 点击词查看代表贴与趋势</p>

          {/* 时间滑块 */}
          <div style={{display: 'flex', alignItems: 'center', gap: 12, margin: '8px 0 16px'}}>
            <span style={{fontSize: 12, color: '#aaa'}}>时间</span>
            <input
                type="range"
                min={0}
                max={Math.max(0, snaps.length - 1)}
                step={1}
                value={idx || 0}
                onChange={e => loadByIdx(Number(e.target.value))}
                style={{flex: 1}}
            />
            <span style={{fontSize: 12, color: '#bbb', width: 200, textAlign: 'right'}}>
              {tsText || 'latest'}
            </span>
            <button
                onClick={refreshToLatest}
                style={{
                  marginLeft: 12,
                  background: '#333',
                  color: '#ddd',
                  border: '1px solid #444',
                  borderRadius: 6,
                  padding: '4px 8px'
                }}
            >
              回到最新
            </button>
          </div>

          <WordCloud data={data} onClick={loadDetail}/>
        </div>

        <div>
          <h3>详情 {term ? `· ${term}` : ''}</h3>
          {detail ? (
              <div>
              {/* 一句话总结 */}
              <h4>一句话总结</h4>
              <p style={{fontStyle: 'italic', color: '#ddd'}}>
                {loadingSummary ? '生成中…' : (oneLine || '暂无总结')}
              </p>

              {/* 代表贴保留 */}
              <h4>代表贴</h4>
              <ul>
                {detail.samples?.map(s => (
                  <li key={s.id} style={{marginBottom: 8}}>
                    <a href={s.url} target="_blank" rel="noreferrer">
                      {new Date(s.ts).toLocaleString()} · {s.source}
                    </a>
                    <div style={{fontSize: 13, color: '#bbb'}}>{s.excerpt}</div>
                  </li>
                ))}
              </ul>
            </div>
          ) : <p>点击云图中的词查看详情。</p>}
        </div>
      </div>

      {/* 底部：Chat + 提示 */}
      <div style={{ padding: '0 24px 24px' }}>
        <div style={{ display:'grid', gridTemplateColumns:'2fr 1fr', gap:16 }}>
          <ChatPanel onUpdated={refreshToLatest} />
          <div style={{ border:'1px dashed #444', borderRadius:12, padding:12 }}>
            <div style={{ fontWeight:600, marginBottom:8 }}>提示语示例</div>
            <ul style={{ margin:0, paddingLeft:16, lineHeight:1.6 }}>
              <li>关注 senolytics, gene therapy；每10分钟</li>
              <li>关注 端粒, 干细胞；每1小时</li>
              <li>切换子版块：longevity, LifeExtension</li>
              <li>查看当前配置</li>
            </ul>
            <div style={{ fontSize:12, color:'#aaa', marginTop:8 }}>
              说明：系统会解析“关注/每X分钟/每X小时”等指令，自动更新抓取关键词与频率。
            </div>
          </div>
        </div>
      </div>
    </div>
  );

}
