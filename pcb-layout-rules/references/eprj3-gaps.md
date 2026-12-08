# easyeda-eprj3 DRC 的覆盖边界（实测）

**结论先行：eprj3 的 DRC 是电气 + 几何门禁，机械维度几乎为零。**
这不是它的缺陷——它定位是"构建 + 电气门禁"。机械那一半由 `pcb-layout-rules` 补。

## 一、eprj3 有什么

### 五道门（`build.js`）

`validate` → `erc`(E001-E008) → `lint-layout`(L001-L010) → `drc`(D001-D014) → `intent`(I001-I006)

### DRC 14 项

| 代码 | 级别 | 检查什么 | 机械相关 |
|---|---|---|---|
| D001 | error | 铜到铜间距 < clearance | — |
| D002 | error | 线宽 < 最小值 | — |
| **D003** | error | **铜到板边间距**（对真实 OUTLINE 多边形测） | 部分 |
| D004 | error | 网络未完全连通 | — |
| D005 | error | 板框缺失/退化 | 板框存在性 |
| D006 | warn | 地网无铺铜 | — |
| D007 | warn | 焊盘无网络 | — |
| D008 | warn | 过孔尺寸越界 | — |
| D009 | error | 钻孔 < 制造下限（DFM） | 制造 |
| D010 | warn | 环宽 < 最小值（DFM） | 制造 |
| D011 | warn | 丝印压焊盘（DFM） | — |
| D012 | warn | 同网络走线锐角（DFM） | — |
| **D013** | error | **footprint body 重叠** | 部分 |
| **D014** | error | **footprint body 出板框** | 部分 |

默认值：`clearance 10` / `minTrack 8` / `edge 12` / `viaMin 16` / `viaMax 60` / `minDrill 12` / `minRing 4` / `minAngle 45`（单位 mil）

## 二、D013/D014 的真实口径（关键）

eprj3 源码 `drc.js` L100 注释：

```js
const footprints = [];   // body extents per placed footprint (courtyard proxy)
```

L108-118：

```js
// Footprint body extent: the FOOTPRINT doc's PART BBOX rotated into board
// coordinates. Pads-only fallback when the doc has no PART record.
const partRec = fpDoc.records.find((pr) => pr.type === 'PART' && pr.body && Array.isArray(pr.body.BBOX));
```

**所以 D013/D014 判的是 `PART BBOX` 旋转后的 AABB，eprj3 自己叫它 "courtyard proxy"（courtyard 代理）。**

### 三个后果

1. **不是真实 courtyard。** 12-07 实测：`ILIB_FootprintGeometry` 有 `courtyardBBox` 字段位，但系统库实际返回 `null`（C2906290 实测）。所以谁都拿不到真 courtyard，只能用 BBOX 代理。
2. **BBOX 口径可能是 fullBBox（含焊盘）而非 bodyBBox。** 实测 C2906290：`bodyBBox` 11.58×8.30mm，`fullBBox` 12.24×8.30mm。差 0.66mm。
3. **D014 判"出板框"对沉板连接器是误判方向。** 沉板件唇口本来就该伸出板边——D014 会报它"出板"，而真正该报的是"完全在板内"（唇口没伸出，插头插不进）。这是 M007 存在的理由。

## 三、eprj3 结构上抓不到的（= mech.js 的 12 项）

| 维度 | eprj3 | 后果 | mech.js |
|---|---|---|---|
| **Z 向高度** | 零覆盖。`grep height scripts/lib/{drc,lint,intent}.js` 只命中 `d.height`（焊盘高度，非器件高度） | 12-04 的 `height()` 是死代码，Z 向干涉零检查 | **M004** |
| **双面管控** | `footprints[].layer` 字段存在（1/2），但**没有任何规则用它** | USB-C 正下方塞 SD 卡座这类结构死锁抓不到 | **M005** |
| **插拔包络** | 零覆盖 | 卡体外伸、线缆出线、手指空间全靠人脑 | **M006** |
| **沉板结构** | 零语义。D014 反而把"唇口外伸"当违规 | 12-05 沉板概念错 + 唇口外伸 0.002mm | **M007** |
| **禁布区** | `add-region.js` 只有 pour 语义，无 keepout/天线区语义 | 天线净空区可被随意放件走铜 | **M008** |
| **板厚匹配** | 零覆盖 | CB0.8 配 1.6mm 板 = 插不进卡槽 | **M009** |
| **装配顺序** | 零覆盖 | "先装 A 才能焊 B"抓不到 | **M011** |
| **接口件焊盘边距** | D003 判铜到板边，但 12-04 的自写检查器跳过了 J1/J2 | 壳焊盘贴板边 | **M003**（按焊盘算，不跳过） |

### 关于 D003 vs M003

D003 判的是**铜（track/pad）到板边**，默认 `edge: 12` mil。
M003 判的是**焊盘到板边**，阈值 `20` mil（更严），且**接口件不跳过**。

两者不冲突：D003 是电气安全间距，M003 是制造可行性（焊盘骑板边打样必出问题）。

## 四、eprj3 自己承认的空白

`easyeda-eprj3/SKILL.md` 把这些明确列进"客户端必须复核（本地无证据）"栏：

- 3D 干涉
- 装配空间
- 结构禁布

**作者显然认这个风险**，所以 `netlist.js --audit` 明确要求 "fresh sub-agent with no inherited context"，
`easyeda-schematic-review` 强制每条 finding 引 uid/pin/net/drc/bom 证据。

`pcb-layout-rules` 沿用同一范式：**只报有几何证据的项，拿不到证据的显式标注"必须人工验证"**。

## 五、几何提取的复用方式

`mech.js` 不重写解析器，直接：

```js
const { E, drc } = lib();           // require eprj3 的 scripts/lib/{eprj3,drc}.js
const geo = drc.pcbGeometry(target); // 复用它的几何提取
```

### eprj3 的 `pcbGeometry()` 返回

`footprints[{ref, rect, layer}]` / `pads[{ref,num,net,x,y,w,h,hole,layer}]` /
`tracks` / `vias` / `pours` / `regions` / `strings` / `outline` / `outlinePts`

### mech.js 在外层补的三个字段

| 字段 | 为什么需要 |
|---|---|
| `footprints[].hasThru` | 12-04 的卡包络只测 back 面，**漏了通孔件背面引脚**。通孔件两面都占空间 |
| `pads[].layer = 'thru'` | 同上。eprj3 给的是 1/2 数字，机械检查要区分 front/back/thru |
| `copper[]` 统一形状 | 禁布区检查要把 pad/track/via/pour 统一成可判交的形状 |

**不改 eprj3 任何文件。** eprj3 迭代快（CHANGELOG 到 2.2.11），只依赖它导出的 `pcbGeometry` 签名。

### 解析格式（实测）

`.eprj3` 是**工程清单**（1.7KB，不含几何）。真正的 PCB 数据在同目录 `pcb/*.epcb2`。

`.epcb2` 格式是三段式，**不是纯 JSON 行**：

```
{"type":"DOCHEAD","ticket":1}||{"docType":"SYMBOL","uuid":"...","version":"..."}|
{"type":"META","ticket":1,"id":"META"}||{"title":"HDR12_J4","docType":2,...}|
```

`mech.js` 的 `--pcb` 接受两种：给 `.epcb2` 直接读；给 `.eprj3` 会自动找同目录 `pcb/*.epcb2`。

## 六、实测验证（12-04 ESP32-S3 真实 PCB）

`deliver_v3/pcb/PCB1.epcb2`（711KB）：41 器件 / 199 焊盘 / 板框 1770×1496 mil（44.958×37.998mm）

| 场景 | 结果 |
|---|---|
| 真实 PCB 几何提取 | ✅ 41 footprints / 199 pads / 215 copper |
| J1 通孔标记 | ✅ `hasThru: true`（20 焊盘）—— 12-04 漏的就是这个 |
| **SW1/SW2/SW3 焊盘距板边 13.7mil** | ✅ M003 报 6 条（旧检查器跳过接口件，没报） |
| **J1 唇口未伸出板边** | ✅ M007 报 1 条 —— 正是记忆里"实测 0.002 vs 声称 0.80"那个矛盾 |
| 天线净空区放 SW1/SW2 | ✅ M008 报 |
| 正面限高 2.0mm vs J1 2.56/SW 2.5 | ✅ M004 报 4 条 |
| J1 改 CB0.8 + 板厚 1.6 | ✅ M009 报 |
| lock side=back vs PCB 实际 front | ✅ M005 报（交接漂移） |
| **J2 压在 J1 投影区背面** | ✅ M005 报"插拔件 J1 的投影区在背面被 J2 占用"—— **12-04 那个结构死锁** |
| 插拔包络（SW 挡 J1 右侧 0.8mm） | ✅ 无误报（SW 实际不在外伸区） |

### 一条记忆修正

12-04 记忆里写"J2 壳焊盘 pad9 外缘 x=1770.0（**0.0mil**）贴板边"。
实测当前 `deliver_v3` 的 J2 pad9 距板边 **25.6mil**，不是 0.0mil。
那条记录已过时——后续版本应该修过，或当时用的是另一套坐标系。**以当前实测为准。**
