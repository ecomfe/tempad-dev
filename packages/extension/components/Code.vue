<script setup lang="ts">
import { useEventListener } from '@vueuse/core'
import { computed, toRef, useTemplateRef, watchPostEffect } from 'vue'

import { useCopy, useScrollbar } from '@/composables'
import { usePrismLanguages } from '@/composables/prism'
import { transformHTML } from '@/utils/dom'

import IconButton from './IconButton.vue'
import Copy from './icons/Copy.vue'

const props = defineProps<{
  title: string
  lang: string
  code: string
  link?: string
}>()

const content = useTemplateRef('content')
const body = useTemplateRef('body')
useScrollbar(content, {
  overflow: {
    y: 'hidden'
  },
  scrollbars: {
    autoHideDelay: 0,
    clickScroll: true
  }
})

const prismAlias: Record<string, string> = {
  vue: 'html'
}

const prismReady = usePrismLanguages()

const code = toRef(props, 'code')

const lang = computed(() => prismAlias[props.lang] || props.lang)

const highlighted = computed(() => {
  // Recompute after asynchronously loaded grammars become available.
  void prismReady.value
  const Prism = window.Prism
  const grammar = Prism?.languages[lang.value]
  if (!Prism || !grammar) return null
  try {
    return Prism.highlight(code.value, grammar, lang.value)
  } catch {
    // A broken grammar must not leave the previous layer's code on screen.
    return null
  }
})

watchPostEffect(() => {
  const target = body.value
  if (!target) return
  const html = highlighted.value
  if (html === null) {
    target.textContent = code.value
    return
  }
  target.replaceChildren(
    transformHTML(html, (tpl) => {
      tpl.querySelectorAll<HTMLElement>('.token.variable, .token.constant').forEach((el) => {
        el.setAttribute('tabindex', '0')
        el.setAttribute('role', 'button')
        el.classList.add('copyable')
        el.dataset.tooltipType = 'text'
        el.dataset.tooltip = 'Copy'
      })

      tpl.querySelectorAll('.token.color').forEach((el) => {
        const span = document.createElement('span')
        span.className = 'token chit'
        span.style.backgroundColor = el.textContent || 'transparent'
        el.before(span)
      })
    })
  )
})

const lineNumbers = computed(() => {
  const source = code.value
  let numbers = '1'
  let line = 1
  for (let i = source.indexOf('\n'); i !== -1; i = source.indexOf('\n', i + 1)) {
    numbers += `\n${++line}`
  }
  return numbers
})
const copy = useCopy(code)

function handleCopy() {
  void copy()
}

function handleClick(event: MouseEvent) {
  const target = event.target as Element | null
  const token = target?.closest('.token.copyable')
  if (token) {
    void copy(token as HTMLElement)
  }
}

useEventListener(content, 'keydown', (event: KeyboardEvent) => {
  if (event.key !== 'Enter' && event.key !== ' ') return
  const token = (event.target as Element | null)?.closest<HTMLElement>('.token.copyable')
  if (!token) return
  event.preventDefault()
  void copy(token)
})
</script>

<template>
  <section class="tp-code">
    <header class="tp-row tp-row-justify tp-code-header">
      <h3 class="tp-code-title">{{ title }}</h3>
      <div class="tp-row tp-gap">
        <slot name="actions" />
        <IconButton title="Copy" @click="handleCopy">
          <Copy />
        </IconButton>
      </div>
    </header>
    <div class="tp-code-block">
      <div class="tp-code-line-numbers" aria-hidden="true">{{ lineNumbers }}</div>
      <pre class="tp-code-content" ref="content"><code ref="body" @click="handleClick"/></pre>
    </div>
  </section>
</template>

<style scoped>
.tp-code-header {
  width: 100%;
  min-height: 32px;
  border-radius: var(--radius-medium) var(--radius-medium) 0 0;
  padding: 0;
  background-color: var(--color-bg);
  text-overflow: ellipsis;
  overflow: hidden;
  white-space: nowrap;
  user-select: none;
  cursor: default;
}

.tp-code-title {
  padding: 8px 0;
  font-weight: 400;
  color: var(--color-text);
  margin: 0;
}

.tp-code-block {
  display: flex;
  flex-direction: row;
  background-color: transparent;
  border-radius: var(--radius-medium, 2px);
  box-shadow: 0 0 0 1px var(--color-border-code-well);
  margin: 1px 0;
  padding: 8px 0 0;
  -webkit-font-smoothing: antialiased;
  font-family:
    Roboto Mono,
    Monaco,
    Courier New,
    monospace;
  font-weight: 400;
  line-height: 18px;
  font-size: 11px;
  letter-spacing: 0.005em;
}

.tp-code-line-numbers {
  white-space: pre;
  text-align: right;
  user-select: none;
  min-width: 20px;
  border-radius: 2px 0 0 2px;
  flex-shrink: 0;
  margin-top: -8px;
  padding: 8px 4px 0;
  border-right: 1px solid var(--color-border-code-well);
  color: var(--color-text-tertiary);
}

.tp-code-content {
  margin: 0;
  font: inherit;
  padding: 0 8px 8px;
  overflow-x: auto;
  user-select: text;
  cursor: text;
}

.tp-code-content code {
  font: inherit;
}

.tp-code-content :deep(.os-scrollbar) {
  cursor: default;
}

.tp-code-content:has(.os-scrollbar-visible) {
  padding-bottom: 16px;
}

.tp-code-content::selection {
  background-color: var(--color-texthighlight, #0d99ff);
}
</style>

<style>
.tp-code-content {
  color: var(--color-codevalue);
}

.tp-code-content .token {
  color: var(--color-text);
}

.tp-code-content .token.property {
  color: var(--color-text);
}

.tp-code-content .token.plain,
.tp-code-content .token.color {
  color: var(--color-codevalue);
}

.tp-code-content .token.selector {
  color: var(--color-codeclassname);
}

.tp-code-content .token.function {
  color: var(--color-codeaccent);
}

.tp-code-content .token.string {
  color: var(--color-codestring);
}

.tp-code-content .token.comment {
  color: var(--color-codecomment);
}

.tp-code-content .token.url {
  color: var(--color-codevalue);
}

.tp-code-content .token.keyword {
  color: var(--color-codeaccent);
}

.tp-code-content .token.tag {
  color: var(--color-codetag);
}

.tp-code-content .token.tag .token.punctuation {
  color: var(--color-text);
}

.tp-code-content .token.attr-name {
  color: var(--color-codeattribute);
}

.tp-code-content .token.attr-value {
  color: var(--color-codeclassname);
}

.tp-code-content .token.boolean,
.highlight .token.number {
  color: var(--color-codevalue);
}

.tp-code-content .token.number,
.tp-code-content .token.unit {
  color: var(--color-codevalue);
}

.tp-code-content .token.copyable {
  text-decoration-line: underline;
  text-decoration-color: color-mix(in srgb, var(--color-codevariable) 50%, transparent);
  text-decoration-style: dashed;
  text-decoration-thickness: 1px;
  text-underline-offset: 2px;
  cursor: pointer;
  -webkit-user-select: text;
  user-select: text;
  background: transparent;
  display: unset;
  line-height: 130%;
  border-radius: 4px;
  padding: 0 2px;
  margin: -2px;
  outline: 2px solid transparent;
}

.tp-code-content .token.copyable:hover {
  background: color-mix(in srgb, var(--color-codevariable) 15%, transparent);
}

.tp-code-content .token.copyable:focus-visible {
  outline: 2px solid var(--color-border-selected);
  outline-offset: -2px;
}

.tp-code-content .token.variable:focus {
  outline: 2px solid var(--color-border-selected);
  outline-offset: -2px;
}

.tp-code-content .token.variable:focus:not(:focus-visible) {
  outline: 2px solid transparent;
}

.tp-code-content .token.chit {
  width: 12px;
  height: 12px;
  display: inline-block;
  margin-right: 2px;
  transform: translateY(-1px);
  vertical-align: middle;
  border-radius: 2px;
  border: 1px solid var(--color-border);
  cursor: default;
}
</style>
