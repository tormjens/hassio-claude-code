<script setup lang="ts">
import { computed } from 'vue';
import { Marked } from 'marked';
import DOMPurify from 'dompurify';
import { toast } from 'vue-sonner';
import { copyText } from '@/lib/clipboard';
import { escapeHtml, highlightToHtml } from '@/lib/highlight';
import { t } from '@/i18n';

// Lucide's "copy" and "check" icons, inlined because the blocks are raw HTML.
const icon = (cls: string, paths: string) =>
  `<svg class="${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
const COPY_ICONS =
  icon('icon-copy', '<rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>') +
  icon('icon-check', '<path d="M20 6 9 17l-5-5"/>');

const marked = new Marked({ gfm: true, breaks: true });
marked.use({
  renderer: {
    code({ text, lang }: { text: string; lang?: string }) {
      const language = lang?.trim().toLowerCase();
      const body = highlightToHtml(text, language);
      const label = escapeHtml(t('transcript.copyCode')).replace(/"/g, '&quot;');
      return (
        `<div class="code-block"><pre><code class="hljs${language ? ` language-${language}` : ''}">${body}</code></pre>` +
        `<button type="button" class="copy-code" title="${label}" aria-label="${label}">${COPY_ICONS}</button></div>`
      );
    },
  },
});

// Open links in a new tab (the app runs inside the Home Assistant ingress frame).
DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  if (node.tagName === 'A') {
    node.setAttribute('target', '_blank');
    node.setAttribute('rel', 'noopener noreferrer nofollow');
  }
});

const props = defineProps<{ text: string }>();

const html = computed(() =>
  DOMPurify.sanitize(marked.parse(props.text ?? '', { async: false }) as string, {
    ADD_ATTR: ['target', 'rel'],
  }),
);

const resetTimers = new WeakMap<Element, number>();

function setCopied(button: Element, copied: boolean) {
  const label = t(copied ? 'transcript.copied' : 'transcript.copyCode');
  button.classList.toggle('copied', copied);
  button.setAttribute('title', label);
  button.setAttribute('aria-label', label);
}

/** One delegated handler, since the buttons live inside v-html. */
async function onClick(e: MouseEvent) {
  const button = (e.target as Element).closest('.copy-code');
  const code = button?.parentElement?.querySelector('pre code');
  if (!button || !code) return;
  if (!(await copyText(code.textContent ?? ''))) {
    toast.error(t('transcript.copyFailed'));
    return;
  }
  setCopied(button, true);
  window.clearTimeout(resetTimers.get(button));
  resetTimers.set(button, window.setTimeout(() => setCopied(button, false), 2000));
}
</script>

<template>
  <div class="md" v-html="html" @click="onClick" />
</template>
