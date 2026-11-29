<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { api, type ProviderStatus } from './console-api'

type Candidate = { model: string; verified: boolean }
type Catalog = { models: Candidate[]; catalogWarning: string | null }
type Result = { model: string; status: 'verified' | 'skipped' | 'failed' | 'unknown'; message?: string }

const props = defineProps<{ providers: ProviderStatus[] }>()
const endpoint = '/api/codex/desktop'
const providerName = ref('')
const model = ref('')
const catalog = ref<Catalog | null>(null)
const results = ref<Result[]>([])
const activity = ref('')
const message = ref('')
const error = ref('')
const selectedProvider = computed(() => props.providers.find(provider => provider.name === providerName.value))
const verifiedCount = computed(() => catalog.value?.models.filter(item => item.verified).length ?? 0)
const statusLabels = { verified: '已验证', skipped: '已有验证', failed: '未通过', unknown: '待确认' }

function readCatalog(next: Catalog) {
  catalog.value = next
  if (!next.models.some(item => item.model === model.value)) {
    model.value = next.models.find(item => !item.verified)?.model ?? next.models[0]?.model ?? ''
  }
}

function markVerified(models: string[]) {
  for (const candidate of catalog.value?.models ?? []) {
    if (models.includes(candidate.model)) candidate.verified = true
  }
}

function post<T>(action: string, body: Record<string, unknown>) {
  return api<T>(`${endpoint}/${action}`, { method: 'POST', body: JSON.stringify(body) })
}

async function run(progress: string, action: () => Promise<void>) {
  activity.value = progress
  error.value = ''; message.value = ''
  try { await action() }
  catch (reason) { error.value = reason instanceof Error ? reason.message : String(reason) }
  finally { activity.value = '' }
}

async function loadModels(action: 'cache' | 'refresh' | 'scan') {
  if (!providerName.value || activity.value) return
  const name = providerName.value
  await run(action === 'cache' ? '读取模型目录…' : '刷新模型目录…', async () => {
    const next = action === 'cache'
      ? await api<Catalog>(`${endpoint}/claude-models?name=${encodeURIComponent(name)}`)
      : await post<Catalog>('discover-claude', { name })
    readCatalog(next)
    if (action !== 'scan') return
    const models = next.models.filter(item => !item.verified).map(item => item.model)
    if (!models.length) {
      message.value = next.models.length ? '目录中的 Claude 模型均已验证。' : '未发现候选 Claude 模型。'
      return
    }
    if (!window.confirm(`${next.catalogWarning ? `${next.catalogWarning}\n` : ''}扫描 ${name} 的 ${models.length} 个未验证模型，最多发送 ${models.length * 2} 次真实请求（可能计费）。继续？`)) return
    activity.value = `正在逐个验证 ${models.length} 个模型；请保持 ai web 运行…`
    results.value = []
    const result = await post<{ results: Result[] }>('scan-claude', { name, models })
    results.value = result.results
    markVerified(result.results.filter(item => item.status === 'verified' || item.status === 'skipped').map(item => item.model))
    message.value = `扫描完成：${result.results.filter(item => item.status === 'verified').length} 个新通过。`
  })
}

async function verifyModel() {
  if (activity.value || !providerName.value || !model.value) return
  const name = providerName.value
  const selected = model.value
  if (!window.confirm(`验证 ${name} · ${selected}，最多发送两次真实请求（可能计费）。继续？`)) return
  await run(`正在验证 ${selected}…`, async () => {
    const result = await post<{ effect: string }>('verify-claude', { name, model: selected })
    markVerified([selected])
    results.value = results.value.filter(item => item.model !== selected)
    message.value = result.effect
  })
}

watch(providerName, () => {
  catalog.value = null; results.value = []; model.value = ''; error.value = ''; message.value = ''
  void loadModels('cache')
})
</script>

<template>
  <h3>Claude 模型验证</h3>
  <p>验证通过的模型会加入已接入 Provider 的菜单。刷新目录不调用模型；只有确认验证或扫描才会发送测试请求，不发送聊天内容。</p>
  <div class="form-grid">
    <label>Provider<select v-model="providerName" :disabled="!!activity"><option value="" disabled>选择 Provider</option><option v-for="provider in providers" :key="provider.name" :value="provider.name">{{ provider.name }}{{ provider.codexDesktop ? '' : '（未接入）' }}</option></select></label>
    <label>Claude 模型<select v-model="model" :disabled="!!activity || !catalog?.models.length"><option value="" disabled>选择模型</option><option v-for="candidate in catalog?.models ?? []" :key="candidate.model" :value="candidate.model">{{ candidate.model }} · {{ candidate.verified ? '已验证' : '未验证' }}</option></select></label>
  </div>
  <div class="button-row">
    <button type="button" class="button" :disabled="!!activity || !selectedProvider" @click="loadModels('refresh')">刷新目录</button>
    <button type="button" class="button" :disabled="!!activity || !model" @click="verifyModel">验证所选模型</button>
    <button type="button" class="button primary" :disabled="!!activity || !selectedProvider" @click="loadModels('scan')">扫描未验证模型</button>
  </div>
  <p v-if="selectedProvider && !selectedProvider.codexDesktop" class="footnote">该 Provider 尚未接入，验证不改变接入状态。</p>
  <p v-if="catalog" class="footnote">候选 {{ catalog.models.length }} 个，已通过 Messages 验证 {{ verifiedCount }} 个。{{ catalog.catalogWarning ?? '' }}</p>
  <p v-if="activity || message" role="status">{{ activity || message }}</p>
  <div v-if="error" class="error-banner" role="alert">{{ error }}</div>
  <div v-for="result in results" :key="result.model" class="file-row">
    <span><strong>{{ result.model }}</strong><small v-if="result.message" class="table-sub">{{ result.message }}</small></span><span>{{ statusLabels[result.status] }}</span>
  </div>
</template>
