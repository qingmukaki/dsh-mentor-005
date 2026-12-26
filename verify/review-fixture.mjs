// Scripted worker data only. Keep fixtures independent of the parser/renderer.
// fixture.txt is the one-line in-memory file in offline-host.mjs.
export function packet(version=1,count=1){
  return {version,items:Array.from({length:count},(_,i)=>({id:`C${i+1}`,status:'verified',result:`样本检查 ${i+1}`,sources:['fixture.txt:1']})),
    deviations:'无',issues:'无',risks:'仅隔离样本'}
}
export function cited(summary,version=1,count=1){
  return [summary,`验收 v${version}`,...Array.from({length:count},(_,i)=>`C${i+1} 已验证：样本检查 ${i+1} [1]`),
    '方案偏差：无','异常：无','剩余风险：仅隔离样本','参考依据','[1] fixture.txt:1'].join('\n')
}
