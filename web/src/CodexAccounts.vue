<script setup lang="ts">
import { ref, onMounted, onBeforeUnmount } from 'vue'
import { api } from './console-api'

type Account = { id: string; label: string; available: boolean }
type Login = { status: 'idle' | 'pending' | 'done' | 'error'; url?: string; message?: string }
const endpoint = '/api/codex/desktop/accounts'
const accounts = ref<Account[]>([])
const login = ref<Login>({ status: 'idle' })
const error = ref('')
const busy = ref(false)
let timer: ReturnType<typeof setTimeout> | undefined
let mounted = true

async function refresh() {
  clearTimeout(timer)
  try {
    const next = await api<{ accounts: Account[]; login: Login }>(endpoint)
    accounts.value = next.accounts
    login.value = next.login
    error.value = ''
  } catch (e) { error.value = e instanceof Error ? e.message : '读取账号失败' }
  if (mounted && login.value.status === 'pending') timer = setTimeout(refresh, 1000)
}
async function change(action: 'login' | 'cancel' | 'remove', account?: Account) {
  if (busy.value || (account && !confirm('从本机网关移除 ' + account.label + ' 的登录？'))) return
  busy.value = true
  try {
    await api(endpoint + '/' + (account?.id ?? 'login'), { method: action === 'login' ? 'POST' : 'DELETE' })
    await refresh()
  } catch (e) { error.value = e instanceof Error ? e.message : '操作失败' }
  finally { busy.value = false }
}
onMounted(refresh)
onBeforeUnmount(() => { mounted = false; clearTimeout(timer) })
</script>

<template>
  <section class="card spaced">
    <div class="card-head"><div><h2>ChatGPT 账号</h2><p>桌面统一网关使用这些额外账号。在服务配置中开启网关后，重开 Codex，在网关对话中按账号选择模型。</p></div>
      <button class="button" :disabled="busy || login.status === 'pending'" @click="change('login')">添加账号</button></div>
    <p>App 当前登录的账号自动可用。再次登录同一额外账号可更新授权。</p>
    <div v-if="login.status === 'pending'" class="button-row" role="status">
      <a v-if="login.url" :href="login.url" target="_blank" rel="noopener noreferrer" class="button primary">前往 ChatGPT 选择账号并授权</a>
      <span v-else>正在启动官方登录…</span><button class="button" :disabled="busy" @click="change('cancel')">取消登录</button>
    </div>
    <p v-if="login.status === 'done'" role="status">账号登录完成。</p>
    <p v-if="error || login.message" role="alert">{{ error || login.message }}</p>
    <div v-for="account in accounts" :key="account.id" class="file-row"><span>{{ account.label }}{{ account.available ? '' : '（请重新授权）' }}</span>
      <button class="button" :disabled="busy" @click="change('remove', account)">移除</button></div>
  </section>
</template>
