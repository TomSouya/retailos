import { createApp } from 'vue'
import { createPinia } from 'pinia'
import 'element-plus/es/components/message/style/css'
import 'element-plus/es/components/message-box/style/css'
import 'element-plus/es/components/loading/style/css'
import './style.css'
import App from './App.vue'
import router from './router'
import { useAuthStore } from './stores/auth'
import { installErrorReporting } from './utils/error-reporter'

const app = createApp(App)
const pinia = createPinia()

app.use(pinia)
app.use(router)
installErrorReporting(app, router)

// 请求层自动续期成功后，把新令牌同步回 store 与 localStorage，
// 否则 UI 仍持有旧 token，刷新页面又会退回到 401。
window.addEventListener('retailos:token-refreshed', (event) => {
  const { token: nextToken, refreshToken: nextRefresh } = event.detail || {}
  const auth = useAuthStore(pinia)
  auth.applySession({
    token: nextToken,
    refreshToken: nextRefresh,
    user: auth.remoteUser || auth.user,
  })
})

// 任意已登录请求返回 401 且无法续期：清理会话并回到登录页
window.addEventListener('retailos:unauthorized', () => {
  const auth = useAuthStore(pinia)
  auth.logout()
  if (router.currentRoute.value.path !== '/login') {
    router.replace('/login')
  }
})

app.mount('#app')
