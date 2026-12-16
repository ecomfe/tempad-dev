<script setup lang="ts">
const plane =
  'M2 5.51C2 4.81 2.27 4.34 2.88 3.99L6.88 1.68C7.96 1.06 8.5 1.37 8.5 2.61V6.6C8.5 7.3 8.23 7.77 7.62 8.12L3.62 10.43C2.54 11.05 2 10.74 2 9.5Z'
</script>

<template>
  <svg viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-linejoin="round">
    <path :d="plane" />
    <path :d="plane" transform="rotate(180 7 7)" />
  </svg>
</template>
