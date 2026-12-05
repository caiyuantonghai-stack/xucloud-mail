<template>
  <div class="custom-forward-page">
    <h2>{{ $t('customForward') }}</h2>
    <p class="desc">{{ $t('customForwardDesc') }}</p>

    <!-- 自动识别开关 -->
    <div>
      <span>{{ $t('customForwardAutoDetect') }}</span>
      <el-switch v-model="autoDetectOn" :active-value="true" :inactive-value="false" />
      <span>{{ autoDetectOn ? $t('customForwardAutoDetectOn') : $t('customForwardAutoDetectOff') }}</span>
    </div>
    <div>{{ $t('customForwardAutoDetectDesc') }}</div>

    <!-- 白名单（开关开着才显示；用 v-show 而不是 v-if，避免切换时在 el-switch 旁边插入/删除兄弟节点触发
         Element Plus switch 内部 ref 失效崩溃（watch(s) 里 b.value.checked 在 null 上报错、页面白屏） -->
    <div v-show="autoDetectOn">
      <el-input v-model="allowFromText" :placeholder="$t('customForwardAllowFromDesc')" />
      <div>{{ $t('customForwardAllowFrom') }}：{{ $t('customForwardAllowFromDesc') }}</div>
    </div>
    <div class="risk">{{ $t('customForwardRisk') }}</div>

    <div v-if="!settingsLoaded">正在读取设置……</div>

    <!-- 映射表搜索框（只做前端过滤，不动后端） -->
    <el-input v-model="search" placeholder="搜域名邮箱或客户邮箱" clearable />
    <div>共 {{ rows.length }} 条，显示 {{ filteredRows.length }} 条</div>
    <div v-if="filteredRows.length === 0">没有匹配的账号</div>

    <!-- 映射表：左边域名邮箱，右边客户邮箱 -->
    <div v-for="(row, i) in filteredRows" :key="row._key">
      <el-input v-model="row.from" placeholder="域名邮箱（收件）" />
      <el-input v-model="row.to" placeholder="客户邮箱（转给谁）" />
      <el-button @click="removeRow(row)">删除</el-button>
    </div>
    <el-button @click="addRow">+ 添加一行</el-button>

    <div>
      <el-button @click="cancel" :disabled="saving">取消</el-button>
      <el-button type="primary" @click="save" :loading="saving" :disabled="!settingsLoaded">保存</el-button>
    </div>
    <div>保存后下一封信就按新规则转发</div>
  </div>
</template>

<script setup>
import { ref, computed, onMounted } from 'vue'
import { useSettingStore } from '@/store/setting.js'
import { settingSet, settingQuery } from '@/request/setting.js'
import { ElMessage } from 'element-plus'

const settingStore = useSettingStore()
const rows = ref([])          // 每一项 { from, to, _key }，_key 只是前端列表的 key
const search = ref('')
const autoDetectOn = ref(false)
const allowFromText = ref('')
const saving = ref(false)
// 页面自己没拿到过服务器的最新设置前，不能让点“保存”，
// 否则会用空/过期数据把实际映射表冲掉。
const settingsLoaded = ref(false)

const filteredRows = computed(() => {
  const q = search.value.trim().toLowerCase()
  if (!q) return rows.value
  return rows.value.filter(r =>
    String(r.from || '').toLowerCase().includes(q) ||
    String(r.to || '').toLowerCase().includes(q))
})

function rowsFromMap(map) {
  const obj = typeof map === 'string' ? JSON.parse(map || '{}') : (map || {})
  return Object.keys(obj).map((k, i) => ({ from: k, to: obj[k], _key: i }))
}

function applySettings(s) {
  rows.value = rowsFromMap(s.resendForwardMap)
  if (rows.value.length === 0) rows.value = [{ from: '', to: '', _key: 0 }]
  autoDetectOn.value = s.resendAutoDetect === 0
  allowFromText.value = s.resendAutoDetectAllowFrom || ''
}

// 重点修复：不再只信 Pinia 里的 settingStore.settings（可能从来没被真正刷新过，或是
// 别的页面留下的过期快存），每次进这个页面都直接向后端要一次最新设置，
// 用真实服务器数据填充表单，并回写进 settingStore 供其他页面复用。
async function loadFromSettings() {
  settingsLoaded.value = false
  try {
    const data = await settingQuery()
    settingStore.settings = { ...settingStore.settings, ...data }
    if (data.domainList) settingStore.domainList = data.domainList
    applySettings(data)
    settingsLoaded.value = true
  } catch (e) {
    // 拿不到最新设置就不能保存（为空会冲掉数据），保持 settingsLoaded=false，
    // 保存按钮自动禁用，并用当前 store 缓存（如果有）先显示，避免页面彻底空。
    applySettings(settingStore.settings || {})
    ElMessage({ message: '设置读取失败，请刷新重试，未读到最新数据前无法保存', type: 'error' })
  }
}

onMounted(() => {
  loadFromSettings()
})

function addRow() {
  search.value = ''  // 先清空搜索，避免新加的空行被当前关键词过滤掉、看不见
  rows.value.push({ from: '', to: '', _key: Date.now() })
}
function removeRow(row) {
  rows.value = rows.value.filter(r => r !== row)
  if (rows.value.length === 0) rows.value = [{ from: '', to: '', _key: Date.now() }]
}
function cancel() {
  // 重新从服务器拿一遍最新设置，丢弃未保存的修改；不发保存请求
  loadFromSettings()
}

async function save() {
  if (!settingsLoaded.value) {
    ElMessage({ message: '设置还没读取完成，请等一下再保存', type: 'warning' })
    return
  }
  const emailRe = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
  const map = {}
  for (const r of rows.value) {
    const from = String(r.from || '').trim().toLowerCase()
    const to = String(r.to || '').trim().toLowerCase()
    if (!from && !to) continue
    if (!emailRe.test(from) || !emailRe.test(to) || from === to || map[from]) {
      ElMessage({ message: '邮箱格式不正确（或左右相同 / 域名邮箱重复），请检查后再保存', type: 'error' })
      return
    }
    map[from] = to
  }
  saving.value = true
  try {
    // 和 v2/v3 的弹窗保存完全同一个调用：一次提交三个字段，后端 setting-service.js 会校验
    // 白名单格式（不对就抛 BizError，前端显示错误），并把映射表 JSON.stringify 后写进 D1、刷新 KV。
    await settingSet({
      resendForwardMap: map,
      resendAutoDetect: autoDetectOn.value ? 0 : 1,
      resendAutoDetectAllowFrom: allowFromText.value
    })
    ElMessage({ message: '保存成功', type: 'success' })
    // 保存后一定要重新向后端要一遍最新数据（不能只用前端刚保存的值），
    // 保证显示的和数据库里实际存的一致。
    await loadFromSettings()
  } finally {
    saving.value = false
  }
}
</script>

<style lang="scss" scoped>
.custom-forward-page {
  padding: 20px 24px;
  max-width: 720px;
}

.desc {
  font-size: 12px;
  color: grey;
}

.risk {
  font-size: 12px;
  color: #f56c6c;
  background: #fef0f0;
  border: 1px solid #fbc4c4;
  border-radius: 4px;
  padding: 8px 10px;
  margin: 10px 0;
}
</style>
