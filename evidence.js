// The worker supplies an account, never an approval or a verified status.
// Only the expert assesses the substance. This module handles text and size.
export class MaterialError extends Error {}
export const reviewHint=()=> '用 mentor5_review 的 summary 自然汇报成果、实测、偏差、异常、风险及未验原因。建议给出关键位置，返修可只补变化。方案和清单自动附带。'

// Keep useful public links. Do not copy fenced code/logs, credentials, private
// URL parameters or control characters into the review and the last report.
export function reviewText(value){
  return String(value??'').replace(/```[\s\S]*?(?:```|$)/g,'[省略代码或日志]')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu,'')
    .replace(/https?:\/\/[^\s<>"'`，。；）]+/gi,raw=>{
      try{
        const url=new URL(raw)
        if(!url.username&&!url.password)return raw.split(/[?]|#(?=[^#]*=)/,1)[0]
      }catch{}
      return '[省略链接]'
    })
    .replace(/\b(?:bearer\s+|sk-|ghp_)[\w.+/=_-]+/gi,'[已省略]')
    .replace(/(?:密码|口令|密钥|验证码|\b(?:api[_-]?key|token|password|authorization|cookie))['"]?\s*[:=：]\s*(?:"[^"\n]*"|'[^'\n]*'|[^\n，；]+)/gi,'[已省略]')
    .trim()
}

// Tolerate old packets, including notes beside evidence rather than inside it.
// The caller's version is deliberately ignored. Never infer a verdict or
// pending user checks from these rows, and never fetch a cited resource.
const labels={verified:'已验证',failed:'未通过',unverified:'未验证',pending:'待用户确认'}
const notes={deviations:'方案偏差',issues:'异常',risks:'剩余风险'}
const asText=x=>typeof x==='string'?x.trim():''
function legacy(input){
  const packet=input.evidence, rows=packet?.items??input.items, refs=new Map(), lines=[]
  if(asText(packet))lines.push(asText(packet))
  for(const row of Array.isArray(rows)?rows:[]){
    if(typeof row==='string'){lines.push(row);continue}
    const id=asText(row?.id),status=asText(row?.status)
    const head=[id,Object.hasOwn(labels,status)?labels[status]:status].filter(Boolean).join(' ')
    const pointers=new Set()
    for(const raw of [row?.sources].flat()){
      const ref=asText(raw)
      if(!ref)continue
      if(!refs.has(ref))refs.set(ref,refs.size+1)
      pointers.add(`[${refs.get(ref)}]`)
    }
    lines.push(`${head?head+'：':''}${asText(row?.result)}${pointers.size?' '+[...pointers].join(''):''}`)
  }
  for(const [key,label] of Object.entries(notes)){
    const note=asText(packet?.[key])||asText(input[key])
    if(note)lines.push(`${label}：${note}`)
  }
  if(refs.size)lines.push('参考依据',...[...refs].map(([ref,i])=>`[${i}] ${ref}`))
  return reviewText(lines.join('\n'))
}

// In automatic mode the expert sees the complete cleaned candidate. Retain
// only a locator index in the private report, not a second copy of the chat.
function locations(text){
  const refs=text.match(/(?:\[\d+\][ \t]+)?(?:https?:\/\/[^\s<>"'`，。；）]+|event:\d+|(?<![\p{L}\p{N}._/@+-])[\p{L}\p{N}._/@+-]+(?:(?::|#L)\d+(?:-L?\d+)?|::[^\s，。；]+))/gu)??[]
  return ['候选正文见本对话。',...new Set(refs)].join('\n')
}

export function reviewMaterial(input,events){
  const summary=reviewText(input.summary)
  if(!summary)throw new MaterialError('请用自然语言说明成果或补充情况')
  const note=reviewText(input.process), evidence=legacy(input)
  const process=[note,reviewText(input.observations)].filter(Boolean).join('\n')
  const fields={summary,...(process?{process}:{}),...(evidence?{evidence}:{}),
    ...(input.changedFiles?{changedFiles:input.changedFiles.map(reviewText)}:{})}
  const body=[summary,note,evidence].filter(Boolean).join('\n')
  const ids=new Set(Array.from(body.matchAll(/\bevent:(\d+)\b/g),m=>Number(m[1])))
  if(ids.size)fields.observedResultIds=[...ids].filter(id=>events?.has(id))
  return {fields,display:input.automatic?locations(summary):body}
}
