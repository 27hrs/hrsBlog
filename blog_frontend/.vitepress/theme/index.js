import Layout from './Layout.vue'
import MermaidBlock from './components/MermaidBlock.vue'
import './styles/tokens.css'
import './styles/base.css'
import './styles/prose.css'

export default {
  Layout,
  enhanceApp({ app }) {
    // 正文里的 ```mermaid 围栏会被 config.mjs 的 fence 规则编译成这个组件，
    // 标签名必须全局注册，Markdown 编译产物里没有 import 语句可用。
    app.component('MermaidBlock', MermaidBlock)
  },
}
