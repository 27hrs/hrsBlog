<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useId } from 'vue'
import FramePanel from './FramePanel.vue'

const props = defineProps({
  code: { type: String, required: true },
})

/**
 * 围栏规则用 encodeURIComponent 传值（避免引号、尖括号、换行破坏 HTML 属性），
 * 这里解回原始 Mermaid 源码；解码失败就按原样使用，绝不让整页因此崩掉。
 */
const source = computed(() => {
  try {
    return decodeURIComponent(props.code)
  } catch {
    return props.code
  }
})

/** 首行关键字即图表类型，用作面板角标：sequenceDiagram → SEQUENCE、flowchart → FLOWCHART。 */
const diagramKind = computed(() => {
  const head = source.value.trim().split(/[\s({:[\n]/)[0] || ''
  return head.replace(/-v\d+$/i, '').replace(/diagram$/i, '').toUpperCase() || 'MERMAID'
})

const svgHtml = ref('')
const failure = ref('')
const svgHost = ref(null)

// useId 在 SSR 与客户端一致，保证同页多图 id 不撞（mermaid 用它做 SVG id 与选择器）。
const diagramId = `mermaid-${useId().replace(/[^\w-]/g, '')}`

let renderToken = 0
let observer = null
let lastTheme = ''
let disposed = false

/** 只认纯色 token：mermaid 会对颜色做明暗运算，带透明度的值解析不了。 */
const TOKEN_MAP = {
  paper: '--paper',
  paper2: '--paper-2',
  paper3: '--paper-3',
  ink: '--ink',
  inkSoft: '--ink-soft',
  muted: '--muted',
  copper: '--copper',
  copperDeep: '--copper-deep',
  pine: '--pine',
  fontBody: '--font-body',
}

/**
 * 颜色不写死：直接读 tokens.css 的自定义属性。
 * 主题切换后重新读取即可，浅色/深色不需要维护两套配置。
 */
function readTokens() {
  const style = getComputedStyle(document.documentElement)
  return Object.fromEntries(
    Object.entries(TOKEN_MAP).map(([key, name]) => [key, style.getPropertyValue(name).trim()]),
  )
}

function buildConfig(t) {
  return {
    startOnLoad: false,
    // 严格模式：正文来自后台，仍然按不可信输入处理，标签内容走 mermaid 自带清洗。
    securityLevel: 'strict',
    theme: 'base',
    fontFamily: t.fontBody,
    themeVariables: {
      background: t.paper,
      fontSize: '14px',
      // 站点用 --radius: 2px 的近直角，mermaid 默认 5px 圆角偏软。
      radius: 2,
      strokeWidth: 1,
      textColor: t.inkSoft,
      titleColor: t.ink,

      primaryColor: t.paper,
      primaryTextColor: t.ink,
      primaryBorderColor: t.copper,

      secondaryColor: t.paper3,
      secondaryTextColor: t.ink,
      secondaryBorderColor: t.muted,

      tertiaryColor: t.paper3,
      tertiaryTextColor: t.inkSoft,
      tertiaryBorderColor: t.muted,

      lineColor: t.muted,
      mainBkg: t.paper,
      nodeBorder: t.copper,
      nodeTextColor: t.ink,
      clusterBkg: t.paper3,
      clusterBorder: t.muted,
      edgeLabelBackground: t.paper2,

      actorBkg: t.paper2,
      actorBorder: t.copper,
      actorTextColor: t.ink,
      actorLineColor: t.muted,
      signalColor: t.inkSoft,
      signalTextColor: t.inkSoft,
      labelBoxBkgColor: t.paper2,
      labelBoxBorderColor: t.muted,
      labelTextColor: t.ink,
      loopTextColor: t.inkSoft,
      noteBkgColor: t.paper3,
      noteBorderColor: t.copper,
      noteTextColor: t.inkSoft,
      activationBkgColor: t.paper3,
      activationBorderColor: t.copper,
      sequenceNumberColor: t.ink,

      pie1: t.copper,
      pie2: t.pine,
      pie3: t.muted,
      pie4: t.copperDeep,
      pie5: t.inkSoft,
      pieTitleTextColor: t.ink,
      pieSectionTextColor: t.paper,
      pieLegendTextColor: t.inkSoft,
      pieStrokeColor: t.paper,
    },
    // mermaid 自带样式偏粗，统一收成站点的 1px 线宽与虚线分组。
    // 站点是扁平纸感，去掉 neo 外观给节点加的投影。
    themeCSS: `
      .node rect, .node polygon, .node circle, .node path { stroke-width: 1px; }
      .edgePath .path, .flowchart-link { stroke-width: 1px; }
      .cluster rect { stroke-dasharray: 3 3; }
      [data-look='neo'].node rect,
      [data-look='neo'].node polygon,
      [data-look='neo'].node circle,
      [data-look='neo'].cluster rect { filter: none; }
      .nodeLabel, .edgeLabel, .label { font-family: ${t.fontBody}; }
    `,
    flowchart: {
      curve: 'basis',
      htmlLabels: true,
      padding: 14,
      useMaxWidth: true,
      // 默认 200 会把「（上游网关 / 出口）」这类中文短语从中间折断。
      wrappingWidth: 260,
      nodeSpacing: 46,
      rankSpacing: 54,
    },
  }
}

/** 渲染失败时 mermaid 可能把临时容器留在 body 上，顺手清掉。 */
function cleanupTempNodes() {
  for (const prefix of ['d', 'i']) {
    document.getElementById(`${prefix}${diagramId}`)?.remove()
  }
}

async function render() {
  const token = (renderToken += 1)

  try {
    // 动态 import：mermaid 只在含图的页面下载，不进首屏包。
    const { default: mermaid } = await import('mermaid')
    if (disposed || token !== renderToken) return

    mermaid.initialize(buildConfig(readTokens()))
    const { svg, bindFunctions } = await mermaid.render(diagramId, source.value)
    if (disposed || token !== renderToken) return

    svgHtml.value = svg
    failure.value = ''

    // 交互绑定必须在 SVG 进 DOM 之后调用。
    await nextTick()
    if (disposed || token !== renderToken) return
    bindFunctions?.(svgHost.value)
  } catch (error) {
    cleanupTempNodes()
    if (disposed || token !== renderToken) return

    // 语法写错只退化成代码块，不能让一张图把整页拖成白屏。
    svgHtml.value = ''
    failure.value = error?.message || String(error)
    console.warn(`[mermaid] 图表渲染失败（${diagramId}）：`, error)
  }
}

function currentTheme() {
  const root = document.documentElement
  return `${root.dataset.theme || ''}|${root.classList.contains('dark') ? 'dark' : 'light'}`
}

onMounted(() => {
  lastTheme = currentTheme()

  // 主题脚本改的是 data-theme 与 class，两者都要监听；值没变就不重渲染。
  observer = new MutationObserver(() => {
    const next = currentTheme()
    if (next === lastTheme) return
    lastTheme = next
    render()
  })
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme', 'class'],
  })

  render()
})

onBeforeUnmount(() => {
  disposed = true
  observer?.disconnect()
  observer = null
  cleanupTempNodes()
})
</script>

<template>
  <FramePanel as="figure" tone="bare" :label="`DIAGRAM / ${diagramKind}`" class="mermaid-block">
    <div v-if="svgHtml" ref="svgHost" class="mermaid-block__canvas" v-html="svgHtml" />
    <template v-else>
      <pre class="mermaid-block__source"><code>{{ source }}</code></pre>
      <p v-if="failure" class="mermaid-block__error">图表渲染失败，已保留原始代码</p>
    </template>
  </FramePanel>
</template>

<style scoped>
.mermaid-block {
  margin: 1.8em 0;
}

/*
 * 底色放在画布上而不是 FramePanel 上：FramePanel 的 tone 也会设置
 * background，两个组件样式谁后进 CSS 不确定，写在子元素上不受顺序影响。
 */
.mermaid-block__canvas,
.mermaid-block__source {
  background: var(--paper-2);
}

.mermaid-block__canvas {
  padding: 24px 20px;
  overflow-x: auto;
}

.mermaid-block__canvas :deep(svg) {
  max-width: 100%;
  height: auto;
  margin-inline: auto;
}

.mermaid-block__source {
  margin: 0;
  padding: 18px 20px;
  overflow: auto;
  color: var(--ink-soft);
  font-family: var(--font-mono);
  font-size: 12.5px;
  line-height: 1.75;
  tab-size: 2;
}

.mermaid-block__error {
  margin: 0;
  padding: 9px 20px 11px;
  border-top: 1px solid var(--line);
  color: var(--copper);
  font-family: var(--font-mono);
  font-size: 10px;
  letter-spacing: 0.04em;
}

@media (max-width: 720px) {
  .mermaid-block__canvas {
    padding: 18px 14px;
  }

  .mermaid-block__source {
    padding: 15px 16px;
    font-size: 12px;
  }
}
</style>
