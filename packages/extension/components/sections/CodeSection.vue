<script setup lang="ts">
import { computed, shallowRef, watch, onBeforeUnmount } from 'vue'

import type { CodeBlock } from '@/types/codegen'

import Badge from '@/components/Badge.vue'
import Button from '@/components/Button.vue'
import Code from '@/components/Code.vue'
import IconButton from '@/components/IconButton.vue'
import Preview from '@/components/icons/Preview.vue'
import Section from '@/components/Section.vue'
import {
  selectionDirty,
  selectionRevision,
  selectedNode,
  options,
  selectedTemPadComponent,
  activePlugin
} from '@/ui/state'
import { generateCodeBlocksForNode } from '@/utils/codegen'

const componentCode = shallowRef('')
const componentLink = shallowRef('')
const codeBlocks = shallowRef<CodeBlock[]>([])
const codeError = shallowRef('')
const loading = shallowRef(false)
const showLoading = shallowRef(false)
const content = shallowRef<HTMLElement | null>(null)
const loadingHeight = shallowRef(0)
const generation = shallowRef<AbortController>()
const pending = computed(() => selectionDirty.value || !!generation.value)
let loadingTimer: ReturnType<typeof setTimeout> | undefined
const pluginCode = computed(() => activePlugin.value?.code || undefined)
const generationInput = computed(() => ({
  node: selectedNode.value,
  config: {
    cssUnit: options.value.cssUnit,
    rootFontSize: options.value.rootFontSize,
    scale: options.value.scale
  },
  pluginCode: pluginCode.value,
  variableDisplay: options.value.variableDisplay
}))
let contentInput: typeof generationInput.value | null = null

const playButtonTitle = computed(() =>
  componentLink.value
    ? 'Open in TemPad Playground'
    : 'This component was produced with an older version of TemPad Dev that does not provide a Playground link.'
)

async function updateCode() {
  generation.value?.abort()
  const input = generationInput.value
  const node = input.node
  generation.value = node ? new AbortController() : undefined
  const retainCode = node !== null && input === contentInput
  clearTimeout(loadingTimer)
  showLoading.value = false
  loading.value = false
  if (!retainCode) {
    contentInput = null
    codeBlocks.value = []
    componentCode.value = ''
    componentLink.value = ''
  }
  codeError.value = ''

  if (!node || !generation.value) return
  const { signal } = generation.value
  if (!retainCode) {
    loadingHeight.value = content.value?.getBoundingClientRect().height ?? 0
    loading.value = true
  }
  loadingTimer = setTimeout(() => (showLoading.value = true), retainCode ? 300 : 150)

  const tempadComponent = selectedTemPadComponent.value
  componentCode.value = tempadComponent?.code || ''
  componentLink.value = tempadComponent?.link || ''

  try {
    const result = await generateCodeBlocksForNode(node, input.config, input.pluginCode, {
      variableDisplay: input.variableDisplay,
      signal
    })
    if (!signal.aborted) {
      if (
        codeBlocks.value.length !== result.codeBlocks.length ||
        result.codeBlocks.some((block, index) => {
          const previous = codeBlocks.value[index]!
          return (
            block.name !== previous.name ||
            block.title !== previous.title ||
            block.lang !== previous.lang ||
            block.code !== previous.code
          )
        })
      )
        codeBlocks.value = result.codeBlocks
      contentInput = input
    }
  } catch {
    if (!signal.aborted) {
      contentInput = null
      codeBlocks.value = []
      componentCode.value = ''
      componentLink.value = ''
      codeError.value = 'Code generation failed.'
    }
  } finally {
    if (!signal.aborted) {
      generation.value = undefined
      clearTimeout(loadingTimer)
      showLoading.value = false
      loading.value = false
    }
  }
}

watch([selectionRevision, generationInput], updateCode, { immediate: true })
onBeforeUnmount(() => {
  generation.value?.abort()
  clearTimeout(loadingTimer)
})

function open() {
  window.open(componentLink.value)
}
</script>

<template>
  <Section
    v-if="selectedNode"
    :collapsed="!(loading || componentCode || codeBlocks.length || codeError)"
  >
    <template #header>
      <div class="tp-code-header tp-row tp-shrink tp-gap-l">
        Code
        <Badge v-if="activePlugin" title="Code in this section is transformed by this plugin">{{
          activePlugin.name
        }}</Badge>
      </div>
    </template>
    <div
      ref="content"
      class="tp-code-section-content"
      :style="loading ? { minHeight: `${loadingHeight}px` } : undefined"
    >
      <p class="tp-code-status" :class="{ 'tp-code-status-hidden': pluginCode }" role="status">
        {{ showLoading ? 'Generating code…' : '' }}
      </p>
      <div :aria-busy="loading || showLoading">
        <p v-if="codeError" role="alert">
          {{ codeError }} <Button class="tp-code-retry" @click="updateCode">Retry</Button>
        </p>
        <Code
          v-if="componentCode"
          class="tp-code-code"
          title="Component"
          :pending="pending"
          lang="js"
          :link="componentLink"
          :code="componentCode"
        >
          <template #actions>
            <IconButton
              :disabled="pending || !componentLink"
              variant="secondary"
              :title="playButtonTitle"
              @click="open"
            >
              <Preview />
            </IconButton>
          </template>
        </Code>
        <Code
          v-for="{ name, title, lang, code } in codeBlocks"
          :key="name"
          class="tp-code-code"
          :title="title"
          :pending="pending"
          :lang="lang"
          :code="code"
        />
      </div>
    </div>
  </Section>
</template>

<style scoped>
.tp-code-status:empty,
.tp-code-status-hidden {
  margin: 0;
}
.tp-code-status-hidden {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}
.tp-code-code {
  margin-bottom: 8px;
}
</style>
