'use strict';
/**
 * design-rules.js — 将客户端 PCB_Drc 规则配置规范化为 exec/design-rules.json。
 *
 * 只搬运/归一当前安装版 API 实际返回的字段；拿不到的阈值写 available:false / notAvailable，
 * 绝不从默认过孔尺寸推算环距，也不填假值。
 */
const MM_PER_MIL = 0.0254;

function num(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function mmToMil(v) {
  const n = num(v);
  return n === null ? null : n / MM_PER_MIL;
}

function normalize(payload) {
  const configurationName = payload && payload.configurationName ? payload.configurationName : null;
  const raw = payload && payload.configuration ? payload.configuration : null;
  const config = raw && raw.config ? raw.config : null;
  const available = !!(config && typeof config === 'object');

  const viaSizeRule = available && config.Physics && config.Physics['Via Size'] ? config.Physics['Via Size'].viaSize : null;
  const viaForm = viaSizeRule && viaSizeRule.form ? viaSizeRule.form : null;
  const viaUnit = viaSizeRule && viaSizeRule.unit ? viaSizeRule.unit : null;
  const trackRule = available && config.Physics && config.Physics.Track ? config.Physics.Track : null;
  const padHoleRing = available && config['Copper Analysis'] && Array.isArray(config['Copper Analysis']['Pad Hole Ring'])
    ? config['Copper Analysis']['Pad Hole Ring']
    : null;

  const viaSize = viaForm ? {
    unit: viaUnit,
    outerDiameterMinMm: num(viaForm.viaOuterdiameterMin),
    outerDiameterDefaultMm: num(viaForm.viaOuterdiameterDefault),
    outerDiameterMaxMm: num(viaForm.viaOuterdiameterMax),
    innerDiameterMinMm: num(viaForm.viaInnerdiameterMin),
    innerDiameterDefaultMm: num(viaForm.viaInnerdiameterDefault),
    innerDiameterMaxMm: num(viaForm.viaInnerdiameterMax),
  } : null;

  let viaAnnularMinMil = null;
  let viaAnnularReason = '当前安装版 PCB_Drc.getCurrentRuleConfiguration 返回的规则配置中未暴露独立的过孔环距最小值字段。';
  if (viaSize && viaSize.outerDiameterMinMm !== null && viaSize.innerDiameterDefaultMm !== null) {
    // 不推算：外径最小值与内径默认值不是同一条 DRC 规则，不能作为环距门槛。
    viaAnnularReason += ' Via Size 只提供外径/内径范围与默认值，不能等价替代环距规则。';
  }
  if (Array.isArray(padHoleRing) && padHoleRing.length) {
    viaAnnularReason += ` Copper Analysis['Pad Hole Ring'] 有 ${padHoleRing.length} 条原始规则，但安装版 doc api 未公开其字段语义；保留 raw 供人工核对，不自动映射为 viaAnnularMinMil。`;
  } else if (Array.isArray(padHoleRing)) {
    viaAnnularReason += " Copper Analysis['Pad Hole Ring'] 为空数组。";
  }

  return {
    schema: 'pcb-exec/design-rules/1',
    available,
    source: payload && payload.source ? payload.source : 'PCB_Drc.getCurrentRuleConfiguration',
    configurationName,
    configurationNameAvailable: !!configurationName,
    units: {
      viaSize: viaUnit,
      track: trackRule && trackRule.copperThickness1oz && trackRule.copperThickness1oz.unit ? trackRule.copperThickness1oz.unit : null,
    },
    viaSize,
    viaAnnularMinMil,
    viaAnnularMin: {
      available: false,
      notAvailable: 'viaAnnularMinMil',
      reason: available ? viaAnnularReason : '未获取到当前 PCB DRC 规则配置。',
    },
    trackWidthRulesMm: trackRule ? {
      copperThickness1oz: trackRule.copperThickness1oz && trackRule.copperThickness1oz.form ? trackRule.copperThickness1oz.form.data : null,
      copperThickness2oz: trackRule.copperThickness2oz && trackRule.copperThickness2oz.form ? trackRule.copperThickness2oz.form.data : null,
    } : null,
    padHoleRingRaw: padHoleRing,
    netRules: payload && payload.netRules !== undefined ? payload.netRules : null,
    netRulesError: payload && payload.netRulesError ? payload.netRulesError : null,
    raw: config,
    exportedAt: new Date().toISOString(),
  };
}

module.exports = { MM_PER_MIL, mmToMil, normalize };
