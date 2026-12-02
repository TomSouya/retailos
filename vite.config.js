import { fileURLToPath, URL } from 'node:url'
import vue from '@vitejs/plugin-vue'
import { defineConfig } from 'vite'
import Components from 'unplugin-vue-components/vite'
import { ElementPlusResolver } from 'unplugin-vue-components/resolvers'

// 后端地址可用环境变量覆盖：Windows 上 3000 有时落入系统保留端口段（netsh excludedportrange），
// 此时以 VITE_API_PROXY_TARGET=http://127.0.0.1:3100 启动并在后端侧用 PORT=3100。
const apiTarget = process.env.VITE_API_PROXY_TARGET || 'http://127.0.0.1:3000'

const apiProxy = {
  '/api': {
    target: apiTarget,
    changeOrigin: true,
  },
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [
    vue(),
    Components({
      dts: false,
      resolvers: [
        ElementPlusResolver({ importStyle: 'css', directives: true }),
      ],
    }),
  ],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  server: {
    port: 5173,
    host: '127.0.0.1',
    proxy: apiProxy,
  },
  preview: {
    port: 8080,
    host: '127.0.0.1',
    proxy: apiProxy,
    allowedHosts: ['zs2994.de5.net', '.de5.net'],
  },
})
