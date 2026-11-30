# 磁贴样式适配：档位 × 组件 × 断言

概览墙（`/overview`）上的日历 / 时钟 / 倒计时 / 收藏 / 图库五类磁贴，要在
`Size 1–4 × 形状 { square, circle, rectangle } × 方向 { horizontal, vertical }`
的 16 种几何下都成立，并且**大档必须比小档展示更多信息**，而不是同一套内容放大。

本文是该适配的对照表与验收口径。实现位于 `apps/client/src/features/magnetic-tiles/{calendar,clock,countdown,collection,gallery}`，
几何真源在 `features/magnetic-tile/{size.ts,marker.ts}`。

## 1. 几何：格数 → 像素

网格单元 `--magnetic-tile-unit: 60px`、缝 `--magnetic-tile-row-gap|col-gap: 30px`，`track(n) = 60n + 30(n-1)`：

| n | 1 | 2 | 3 | 4 |
|---|---|---|---|---|
| `track(n)` | 60 | 150 | 240 | 330 |

| 形状 | lv1 | lv2 | lv3 | lv4 |
|---|---|---|---|---|
| 方形 / 圆形 | 60² | 150² | 240² | 330² |
| 横矩（宽 = `track(2n)`） | 150×60 | 330×150 | 510×240 | 690×330 |
| 竖矩（高 = `track(2n)`） | 60×150 | 150×330 | 240×510 | 330×690 |

适配**不读视口宽度**：桌面窗口可以从 800px 拖到 3440px，同一屏上还同时存在 1×1 与 2×2 的同类型磁贴，
任何 `sm:/md:/lg:` 断点都必然错一个。档位由 `size`（跨几格）决定，形状由 `shape/direction` 决定，
两者都以类名形式挂在磁贴根（`markerClass()` → `styles.marker styles[lvN] styles[shape] styles[direction]`）。

## 2. 有效容量：`findCapacity(size, shape, direction)`

```ts
// 横矩多一档信息容量，封顶 5（Size 只到 4）
if (shape === 'rectangle' && direction === 'horizontal' && size < 7) return size + 1
return size
```

**容量上限是 5，不是 7。** 任何 `capacity >= 6 / 7` 的门槛都永不触发 —— 这是本轮修掉的一类真实 bug
（日历 `showGods(>=6)`、`showIso(>=7)`，倒计时 `showDate(>=6)`）。

## 3. 各组件字段阶梯（全部在可达区间内）

### 日历 `calendar/marker.tsx`

`mode = wide ? 'wide' : tall ? 'tall' : 'stack'`，`boost = wide ? 1 : 2`，`dense = capacity + boost`（**上限 6**）。

| 字段 | 门槛 | 首次出现的布局 |
|---|---|---|
| 农历 / 干支 / 节日 | `capacity >= 2` | 所有 lv2 |
| 全年月 / 节气 / 宜忌（非宽） | `capacity >= 3` | lv3 方形 |
| chips / 星座 / 月相 / 节气 | `dense >= 4` | lv2 方/竖矩 |
| 物候 | `dense >= 5` | lv3 方/竖矩、lv4 横矩 |
| 喜神财神方位 `gods` | `dense >= 6` | **lv4 全形状** |
| ISO 日期 `iso` | `dense >= 6` | **lv4 全形状** |
| 今日日程 agenda | `wide ? capacity >= 3 : capacity >= 2` | lv2 起 |

### 时钟 `clock/use-clock-marker.ts`

`isCircle` 关掉一切附加信息（圆形只有一个表盘）；`isFlip` 是 lv2 起的翻页钟。

| 字段 | 门槛 |
|---|---|
| 秒 | `!isCircle && capacity >= (isFlip ? 3 : 2) && size >= (isFlip ? 2 : 1)` |
| 侧栏 aside | `capacity >= 2 && !isCircle && !(wide && size === 1)` |
| 上午/下午 | `capacity >= 3` |
| 完整日期 | `capacity >= 4` |
| 星期 | `capacity >= 5`（只有 lv4 横矩） |
| 翻页点 | `size >= 3` |

### 倒计时 `countdown/marker/use-marker.ts`

| 字段 | 门槛 |
|---|---|
| compact（单值 + 进度条） | `size <= 1` |
| 已赚 / 进度轨 / 底栏 | `capacity >= 2` |
| 发薪面板 | `capacity >= 4` |
| 薪酬明细 | `capacity >= 5`（只有 lv4 横矩 = 690×330） |
| 今日日期面板 | `wide && capacity >= 4` |
| 水印装饰 | `wide ? size >= 2 : size >= 3` |

lv2 竖矩（150×330）的底栏原本是 `status + range` 双不可收缩 nowrap，横向超出 2px；
现在竖矩档改纵向堆叠（`flex-direction: column`）并降到 11px，宽度不再参与竞争。

### 收藏 `collection/preview-layout.ts`

`findCollectionPreviewLayout(size, shape, direction, count)` 输出 `count/columns/rows/flow/cell/gapX/gapY/padX/padY/iconScale/frameScale`，
marker 把它们写成 CSS 变量 `--cols/--rows/--cell/--gap-x/--gap-y/--pad-x/--pad-y/--icon`。
预览帧 `container-type: size`，单格 `font-size: 46cqmin`，字形兜底时自适应。

### 图库 `gallery/layout.ts`

`findGalleryGrid(size, shape, direction, count)`：

| 形状 | lv1 | lv2 | lv3 | lv4 |
|---|---|---|---|---|
| 方形 | 2×2 (4) | 2×2 (4) | 3×3 (9) | 3×3 (9) |
| 横矩 | 3×1 (3) | 3×2 (6) | 4×2 (8) | 5×2 (10) |
| 竖矩 | 1×3 (3) | 2×3 (6) | 2×4 (8) | 3×4 (12) |
| 圆形 | 1 (1) | 1 | 1 | 1 |

图片不足时 `pickFilledCols()` 收敛成整除且不超过行数的列数，避免最后一行留半格空洞；
溢出聚合为最后一格 `+N` 蒙层（圆形不压遮罩，否则整张贴黑）。

## 4. 验收：`apps/client/scripts/tile-style-acceptance.mjs`

```powershell
# 前置：pnpm dev 在跑（client Vite 在 8200）
node apps/client/scripts/tile-style-acceptance.mjs --out C:\Users\<你>\.cogito\agent-cache\tiles-acceptance
```

脚本走 `/preview/tiles`（DEV-only 路由，80 块磁贴 = 5 组件 × 16 布局），三档视口
（1280×800 / 1440×900 / 1920×1080）各测一遍，再截真墙面 `/overview?embedded=1`，
输出 `report.json` 与截图。

| 编号 | 断言 | 判定方式 |
|---|---|---|
| V1 | 静态门禁 | `pnpm --filter @cogito/client type-check`、`lint`、`pnpm check:agent-junk` 全绿 |
| V2 | 几何正确 | 每块 `getBoundingClientRect()` 等于 `findExpectedBox(size, shape, direction)`（±1px） |
| V3 | 不溢出 / 不硬裁 | 可见溢出 `scrollWidth > clientWidth + 1` 计数为 0；非 ellipsis 的 hidden 文本裁切计数为 0 |
| V4 | 档位密度可达 | 日历 lv4 必须出现 `gods` + `iso`；倒计时 lv4（非圆）必须出现发薪/薪酬面板；收藏预览格 lv4 > lv1；非圆形的可见文本数 lv4 > lv1 |
| V5 | 图库真分档 | 各形状 lv4 拼贴格数 ≥ 上表容量，且 lv4 > lv1（圆形除外） |
| V6 | 视觉留证 | 每档 5 张组件截图 + 1 张墙面；regular 档另出 20 张 `tile-<component>-lvN.png` 特写 |

### 已知误报与规避

- **绝对定位于水印**：`countdown .decor` 这类出血元素会撑大父级 `scrollWidth`，但视觉上被外层 `overflow: hidden` 收住。脚本跳过 `position: absolute|fixed` 及其父级。
- **`overflow: hidden` 不是修复**：给容器加 `overflow: hidden` 只会把「溢出」变成「裁切」，脚本对非 ellipsis 的裁切单独计数。
- **文本叶子判定**：`textOverflow === 'ellipsis'` 的元素允许被省略号收尾（`.iso/.gods/.lunar` 等都带 ellipsis）。
- **容器查询单位不能挂在容器自己身上**：`.previewCell { container-type: size; font-size: 46cqmin }` 里的 `cqmin` 不是按 cell 计量，而是退化成按最近祖容器（`previewFrame`）求值，于是字形比格子还大、横向溢出。正确写法是把 `cqmin` 放到 cell 内的子元素（`.previewLabel`）。
- **`line-height: 1` 会切字形**：字体行盒通常比 em 高，`line-height: 1` + `overflow: hidden` 会让 `scrollHeight` 大于 `clientHeight`，验收算作硬裁切；文字块给 1.25–1.3。
- **图库不参与行数密度判据**：图库的「密度」是拼贴格数（`data-count`），由 V5 专门判；用可见文本行数去判会把 `+N` 蒙层的有无当成退化。

## 5. 改样式时的注意事项

1. **类名哈希带路径前缀**：`calendar` 与 `countdown` 都有 `marker.module.scss`，哈希不含路径时同名类会串扰；改 fragment 前先确认。
2. **分档碎片是 `@use 'lvN.scss'`**：基座只管结构与默认值，`lv1..lv4` 逐个覆写字号 / padding / 间距；新增字段要在基座里给出默认样式，否则小档会退化成无样式文本。
3. **竖矩与圆形不要用横排底栏**：宽度只有 60–330px，两条 nowrap 文本一定挤压；竖矩纵向堆叠、圆形只留主信息。
4. **圆形是「单值放大」**：不参与密度递增断言，也不要塞多列布局。
5. **`Size` 上限是 4**：新增字段的门槛必须落在 `capacity <= 5` 的可达区间，否则等于永不渲染。
