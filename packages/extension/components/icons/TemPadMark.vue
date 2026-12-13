<script setup lang="ts">
const plane =
  'M1.5 5.5Q1.5 4.5 2.37 4L6.7 1.5Q8 .75 8 2.25V3Q8 3.85 7.25 4.28L6.45 4.75C5 5.6 4.5 6.4 4.5 8V8.5Q4.5 9.35 3.75 9.78L2.8 10.33Q1.5 11.08 1.5 9.58Z'
</script>

<template>
  <svg viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-linejoin="round">
    <path :d="plane" />
    <path :d="plane" transform="rotate(180 7 7)" />
  </svg>
</template>
