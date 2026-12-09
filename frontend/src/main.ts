import { createApp } from 'vue'

import App from './App.vue'
import router from './router'
import './styles/global.css'
import * as resourceRegistry from './data/resources'

const app = createApp(App)
app.use(router)
app.mount('#app')

// 资源懒加载台账与访问日志挂到 window，供 Chromium 性能脚本核对
// 「打开核查列表只获取当前资源、未访问的设备复核页面不提前请求」。
if (typeof window !== 'undefined') {
  ;(window as unknown as { __enviroResources: typeof resourceRegistry }).__enviroResources =
    resourceRegistry
}
